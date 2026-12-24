import type {
  FakturoidInvoicePayload, FakturoidInvoiceResponse,
  FakturoidSubjectPayload, FakturoidSubjectResponse, FakturoidToken,
} from "./types.ts";

interface FakturoidConfig {
  clientId: string;
  clientSecret: string;
  slug: string;
  userAgent: string;
}

interface ClientOptions {
  now?: () => Date;
  maxRetries?: number;
  baseDelayMs?: number;
  persister?: TokenPersister;
}

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const RETRY_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

/** Fakturoid požadavek odmítl, opakovat ho nemá smysl. */
class RejectedError extends Error {}

interface CachedToken {
  token: string;
  expiresAt: Date;
}

export interface TokenPersister {
  load(): Promise<CachedToken | null>;
  save(token: CachedToken): Promise<void>;
}

export class FakturoidClient {
  #cfg: FakturoidConfig;
  #fetch: FetchLike;
  #now: () => Date;
  #maxRetries: number;
  #baseDelayMs: number;
  #cached: CachedToken | null = null;
  #persister: TokenPersister | undefined;

  constructor(cfg: FakturoidConfig, fetchImpl: FetchLike = fetch, opts: ClientOptions = {}) {
    this.#cfg = cfg;
    this.#fetch = fetchImpl;
    this.#now = opts.now ?? (() => new Date());
    this.#maxRetries = opts.maxRetries ?? 3;
    this.#baseDelayMs = opts.baseDelayMs ?? 1000;
    this.#persister = opts.persister;
  }

  async getToken(forceRefresh = false): Promise<string> {
    const now = this.#now();

    // 1. In-memory cache hit
    if (
      !forceRefresh && this.#cached &&
      this.#cached.expiresAt.getTime() - now.getTime() > TOKEN_REFRESH_BUFFER_MS
    ) {
      return this.#cached.token;
    }

    // 2. Persister cache hit (cross-invocation)
    if (!forceRefresh && this.#persister) {
      const loaded = await this.#persister.load();
      if (loaded && loaded.expiresAt.getTime() - now.getTime() > TOKEN_REFRESH_BUFFER_MS) {
        this.#cached = loaded;
        return loaded.token;
      }
    }

    // 3. Fetch fresh
    const auth = btoa(`${this.#cfg.clientId}:${this.#cfg.clientSecret}`);
    const res = await this.#fetch("https://app.fakturoid.cz/api/v3/oauth/token", {
      method: "POST",
      headers: {
        "User-Agent": this.#cfg.userAgent,
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Authorization": `Basic ${auth}`,
      },
      body: JSON.stringify({ grant_type: "client_credentials" }),
    });
    if (!res.ok) {
      throw new Error(`Fakturoid OAuth failed: ${res.status}`);
    }
    const data = await res.json() as FakturoidToken;
    this.#cached = {
      token: data.access_token,
      expiresAt: new Date(now.getTime() + data.expires_in * 1000),
    };
    if (this.#persister) await this.#persister.save(this.#cached);
    return data.access_token;
  }

  async #request<T>(
    path: string,
    init: RequestInit,
    expectJson = true,
    maxAttempts = this.#maxRetries,
  ): Promise<T> {
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const token = await this.getToken();
      const res = await this.#fetch(`https://app.fakturoid.cz/api/v3/accounts/${this.#cfg.slug}${path}`, {
        ...init,
        headers: {
          "User-Agent": this.#cfg.userAgent,
          "Content-Type": "application/json",
          "Accept": "application/json",
          "Authorization": `Bearer ${token}`,
          ...(init.headers ?? {}),
        },
      });
      if (res.ok) {
        return (expectJson ? await res.json() : (undefined as T));
      }
      if (res.status === 401) {
        await this.getToken(true);
        if (attempt === maxAttempts) {
          throw new Error(`Fakturoid 401 after token refresh: ${path}`);
        }
        continue;
      }
      const body = await res.text();
      if (!RETRY_STATUSES.has(res.status)) throw new RejectedError(`Fakturoid ${res.status}: ${body}`);
      lastError = new Error(`Fakturoid ${res.status}: ${body}`);
      if (attempt < maxAttempts) await this.#backoff(attempt);
    }
    throw lastError ?? new Error("Fakturoid request failed without specific error");
  }

  #backoff(attempt: number): Promise<void> {
    return new Promise((r) => setTimeout(r, this.#baseDelayMs * Math.pow(4, attempt - 1)));
  }

  // Fakturoid nemá klíč idempotence a po ztracené odpovědi nepoznáme, jestli záznam vznikl.
  // POST se proto nikdy neopakuje sám, před každým pokusem se záznam hledá podle custom_id.
  async #findOrCreate<T extends { custom_id: string | null; status?: string }>(
    resource: "subjects" | "invoices",
    customId: string,
    body: unknown,
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const found = await this.#request<T[]>(
        `/${resource}.json?custom_id=${encodeURIComponent(customId)}`,
        { method: "GET" },
      );
      const existing = found.find((r) => r.custom_id === customId && r.status !== "cancelled");
      if (existing) return existing;
      try {
        return await this.#request<T>(`/${resource}.json`, { method: "POST", body: JSON.stringify(body) }, true, 1);
      } catch (e) {
        if (e instanceof RejectedError || attempt === this.#maxRetries) throw e;
        await this.#backoff(attempt);
      }
    }
  }

  findOrCreateSubject(payload: FakturoidSubjectPayload): Promise<FakturoidSubjectResponse> {
    return this.#findOrCreate("subjects", payload.custom_id, payload);
  }

  findOrCreateInvoice(payload: FakturoidInvoicePayload): Promise<FakturoidInvoiceResponse> {
    return this.#findOrCreate("invoices", payload.custom_id, { invoice: payload });
  }

  getInvoice(invoiceId: string): Promise<FakturoidInvoiceResponse> {
    return this.#request(`/invoices/${invoiceId}.json`, { method: "GET" });
  }

  async recordPayment(invoiceId: number, paidOn: string): Promise<void> {
    await this.#request<void>(
      `/invoices/${invoiceId}/payments.json`,
      {
        method: "POST",
        body: JSON.stringify({ paid_on: paidOn, mark_document_as_paid: true, send_thank_you_email: false }),
      },
      false,
    );
  }

  async cancelInvoice(invoiceId: number): Promise<void> {
    // Direct fetch: Fakturoid returns 422 on neplátce-DPH accounts because
    // `cancelled` status is plátce-only. Intercept that case with a clearer error
    // instead of leaking the raw "Fakturoid 422: ..." string through #request.
    const token = await this.getToken();
    const res = await this.#fetch(
      `https://app.fakturoid.cz/api/v3/accounts/${this.#cfg.slug}/invoices/${invoiceId}/fire.json?event=cancel`,
      {
        method: "POST",
        headers: {
          "User-Agent": this.#cfg.userAgent,
          "Content-Type": "application/json",
          "Accept": "application/json",
          "Authorization": `Bearer ${token}`,
        },
      },
    );
    if (res.ok) return;
    if (res.status === 422) {
      throw new Error(
        "Fakturoid: nelze stornovat fakturu na účtu neplátce DPH. Použijte refund workflow (vystaví storno fakturu) nebo upravte fakturu ručně ve Fakturoid UI.",
      );
    }
    const body = await res.text();
    throw new Error(`Fakturoid ${res.status}: ${body}`);
  }

  async sendInvoiceEmail(invoiceId: number, email: string): Promise<void> {
    await this.#request<void>(
      `/invoices/${invoiceId}/message.json`,
      {
        method: "POST",
        body: JSON.stringify({ email, subject: "Faktura", message: "Faktura v příloze." }),
      },
      false,
    );
  }

  // Fakturoid v3 generates invoice PDFs asynchronously and returns 204 until ready; retry briefly.
  async downloadPdf(invoiceId: number, delayMs = 1500): Promise<Uint8Array> {
    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const token = await this.getToken();
      const res = await this.#fetch(
        `https://app.fakturoid.cz/api/v3/accounts/${this.#cfg.slug}/invoices/${invoiceId}/download.pdf`,
        {
          headers: {
            "User-Agent": this.#cfg.userAgent,
            "Authorization": `Bearer ${token}`,
          },
        },
      );
      if (res.status === 204) {
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
        throw new Error(`Fakturoid PDF not ready after ${maxAttempts} retries`);
      }
      if (!res.ok) throw new Error(`Fakturoid PDF download failed: ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length === 0) {
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
        throw new Error(`Fakturoid PDF not ready after ${maxAttempts} retries`);
      }
      return bytes;
    }
    throw new Error(`Fakturoid PDF not ready after ${maxAttempts} retries`);
  }
}
