import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { FakturoidClient } from "./fakturoid.ts";

interface FetchCall { url: string; init?: RequestInit }

function makeFakeFetch(responses: Array<{ status: number; body: unknown }>) {
  const calls: FetchCall[] = [];
  let i = 0;
  const fn = async (url: string | URL, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(url), init });
    const r = responses[Math.min(i, responses.length - 1)];
    i++;
    return new Response(JSON.stringify(r.body), {
      status: r.status,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { fn, calls };
}

const CFG = {
  clientId: "cid", clientSecret: "csec", slug: "test", userAgent: "Test (a@b.cz)",
};

Deno.test("FakturoidClient.getToken — fetches and caches token", async () => {
  const { fn, calls } = makeFakeFetch([
    { status: 200, body: { access_token: "tok_abc", expires_in: 7200, token_type: "Bearer" } },
  ]);
  const client = new FakturoidClient(CFG, fn, { now: () => new Date("2026-05-16T10:00:00Z") });
  const tok1 = await client.getToken();
  const tok2 = await client.getToken();
  assertEquals(tok1, "tok_abc");
  assertEquals(tok2, "tok_abc");
  assertEquals(calls.length, 1);
  assertEquals(calls[0].url, "https://app.fakturoid.cz/api/v3/oauth/token");
});

Deno.test("FakturoidClient.getToken — refreshes when within 5 minutes of expiry", async () => {
  const { fn, calls } = makeFakeFetch([
    { status: 200, body: { access_token: "tok_old", expires_in: 240, token_type: "Bearer" } },
    { status: 200, body: { access_token: "tok_new", expires_in: 7200, token_type: "Bearer" } },
  ]);
  const client = new FakturoidClient(CFG, fn);
  const tok1 = await client.getToken();
  const tok2 = await client.getToken();
  assertEquals(tok1, "tok_old");
  assertEquals(tok2, "tok_new");
  assertEquals(calls.length, 2);
});

const TOKEN = { status: 200, body: { access_token: "tok", expires_in: 7200, token_type: "Bearer" } };
const CUSTOMER = {
  subject_id: 7,
  client_name: "Jan Novák", client_street: "", client_city: "", client_zip: "", client_country: "CZ",
  client_registration_no: "", client_vat_no: "",
};
// Prázdné údaje může Fakturoid vrátit jako null.
const DOCUMENT = { id: 42, number: "2026-0042", custom_id: "ord-1", status: "open", public_html_url: "u", ...CUSTOMER, client_vat_no: null };
const PAYLOAD = {
  ...CUSTOMER,
  custom_id: "ord-1",
  lines: [{ name: "Item", quantity: 1, unit_price: "499", vat_rate: 0 }],
  currency: "CZK", language: "cz", payment_method: "card",
  issued_on: "2026-05-16", due_on: "2026-05-16",
};
const methods = (calls: FetchCall[]) => calls.map((c) => c.init?.method);

Deno.test("FakturoidClient.findOrCreateInvoice — looks the document up, then creates it", async () => {
  const { fn, calls } = makeFakeFetch([TOKEN, { status: 200, body: [] }, { status: 201, body: DOCUMENT }]);
  const invoice = await new FakturoidClient(CFG, fn).findOrCreateInvoice(PAYLOAD);
  assertEquals(invoice.number, "2026-0042");
  assertEquals(methods(calls), ["POST", "GET", "POST"]);
  assertEquals(calls[1].url, "https://app.fakturoid.cz/api/v3/accounts/test/invoices.json?custom_id=ord-1");
  assertEquals(calls[2].url, "https://app.fakturoid.cz/api/v3/accounts/test/invoices.json");
  assertEquals(JSON.parse(calls[2].init!.body as string), { invoice: PAYLOAD });
});

Deno.test("FakturoidClient.findOrCreateInvoice — an existing document is returned, not created again", async () => {
  const { fn, calls } = makeFakeFetch([TOKEN, { status: 200, body: [DOCUMENT] }]);
  assertEquals((await new FakturoidClient(CFG, fn).findOrCreateInvoice(PAYLOAD)).id, 42);
  assertEquals(methods(calls), ["POST", "GET"]);
});

Deno.test("FakturoidClient.findOrCreateInvoice — cancelled and foreign documents do not count", async () => {
  const { fn, calls } = makeFakeFetch([
    TOKEN,
    { status: 200, body: [{ ...DOCUMENT, id: 1, status: "cancelled" }, { ...DOCUMENT, id: 2, custom_id: "ord-2" }] },
    { status: 201, body: DOCUMENT },
  ]);
  assertEquals((await new FakturoidClient(CFG, fn).findOrCreateInvoice(PAYLOAD)).id, 42);
  assertEquals(methods(calls), ["POST", "GET", "POST"]);
});

Deno.test("FakturoidClient.findOrCreateInvoice — a lost answer does not create a second document", async () => {
  const { fn, calls } = makeFakeFetch([
    TOKEN,
    { status: 200, body: [] },
    { status: 502, body: {} }, // doklad vznikl, odpověď se ztratila
    { status: 200, body: [DOCUMENT] },
  ]);
  const client = new FakturoidClient(CFG, fn, { baseDelayMs: 0 });
  assertEquals((await client.findOrCreateInvoice(PAYLOAD)).id, 42);
  assertEquals(methods(calls), ["POST", "GET", "POST", "GET"]);
});

Deno.test("FakturoidClient.findOrCreateInvoice — a dropped connection does not create a second document", async () => {
  const { fn, calls } = makeFakeFetch([TOKEN, { status: 200, body: [] }, { status: 200, body: [DOCUMENT] }]);
  let dropped = 0;
  const client = new FakturoidClient(CFG, (url, init) => {
    if (init?.method === "POST" && String(url).endsWith("/invoices.json")) {
      dropped++;
      return Promise.reject(new TypeError("connection reset"));
    }
    return fn(url, init);
  }, { baseDelayMs: 0 });
  assertEquals((await client.findOrCreateInvoice(PAYLOAD)).id, 42);
  assertEquals(dropped, 1);
  assertEquals(methods(calls), ["POST", "GET", "GET"]);
});

Deno.test("FakturoidClient.findOrCreateInvoice — gives up after three attempts", async () => {
  const { fn, calls } = makeFakeFetch([
    TOKEN,
    { status: 200, body: [] }, { status: 500, body: {} },
    { status: 200, body: [] }, { status: 500, body: {} },
    { status: 200, body: [] }, { status: 500, body: {} },
  ]);
  const client = new FakturoidClient(CFG, fn, { baseDelayMs: 0 });
  await assertRejects(() => client.findOrCreateInvoice(PAYLOAD), Error, "500");
  assertEquals(calls.length, 7);
});

Deno.test("FakturoidClient.findOrCreateInvoice — 422 does NOT retry", async () => {
  const { fn, calls } = makeFakeFetch([TOKEN, { status: 200, body: [] }, { status: 422, body: { errors: { lines: ["bad"] } } }]);
  const client = new FakturoidClient(CFG, fn, { baseDelayMs: 0 });
  await assertRejects(() => client.findOrCreateInvoice(PAYLOAD), Error, "422");
  assertEquals(calls.length, 3);
});

Deno.test("FakturoidClient — refreshes token on 401 and retries", async () => {
  const { fn, calls } = makeFakeFetch([
    { status: 200, body: { access_token: "tok_old", expires_in: 7200, token_type: "Bearer" } },
    { status: 401, body: {} },
    { status: 200, body: { access_token: "tok_new", expires_in: 7200, token_type: "Bearer" } },
    { status: 200, body: DOCUMENT },
  ]);
  const client = new FakturoidClient(CFG, fn, { baseDelayMs: 0 });
  assertEquals((await client.getInvoice("42")).id, 42);
  assertEquals(calls.length, 4);
  assertEquals(calls[3].url, "https://app.fakturoid.cz/api/v3/accounts/test/invoices/42.json");
});

Deno.test("FakturoidClient.downloadPdf — returns bytes", async () => {
  const pdfBytes = new Uint8Array([37, 80, 68, 70]); // %PDF
  const calls: FetchCall[] = [];
  const fn = async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/oauth/token")) {
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 7200, token_type: "Bearer" }), { status: 200 });
    }
    return new Response(pdfBytes, { status: 200, headers: { "Content-Type": "application/pdf" } });
  };
  const client = new FakturoidClient(CFG, fn);
  const bytes = await client.downloadPdf(42);
  assertEquals(bytes.length, 4);
  assertEquals(bytes[0], 37);
});

Deno.test("FakturoidClient.downloadPdf — retries on 204 and returns bytes once ready", async () => {
  const pdfBytes = new Uint8Array([37, 80, 68, 70]);
  const calls: FetchCall[] = [];
  let pdfAttempts = 0;
  const fn = async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/oauth/token")) {
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 7200, token_type: "Bearer" }), { status: 200 });
    }
    pdfAttempts++;
    if (pdfAttempts < 3) return new Response(null, { status: 204 });
    return new Response(pdfBytes, { status: 200, headers: { "Content-Type": "application/pdf" } });
  };
  const client = new FakturoidClient(CFG, fn);
  const bytes = await client.downloadPdf(42, 0);
  assertEquals(bytes.length, 4);
  assertEquals(pdfAttempts, 3);
});

Deno.test("FakturoidClient.downloadPdf — throws after exhausting retries on persistent 204", async () => {
  const calls: FetchCall[] = [];
  const fn = async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/oauth/token")) {
      return new Response(JSON.stringify({ access_token: "tok", expires_in: 7200, token_type: "Bearer" }), { status: 200 });
    }
    return new Response(null, { status: 204 });
  };
  const client = new FakturoidClient(CFG, fn);
  await assertRejects(
    () => client.downloadPdf(42, 0),
    Error,
    "not ready",
  );
});

Deno.test("FakturoidClient.recordPayment — POSTs /invoices/{id}/payments.json with paid_on + mark_document_as_paid", async () => {
  const { fn, calls } = makeFakeFetch([
    { status: 200, body: { access_token: "tok", expires_in: 7200, token_type: "Bearer" } },
    { status: 201, body: {} },
  ]);
  const client = new FakturoidClient(CFG, fn);
  await client.recordPayment(42, "2026-05-20");
  assertEquals(calls[1].url, "https://app.fakturoid.cz/api/v3/accounts/test/invoices/42/payments.json");
  assertEquals(calls[1].init?.method, "POST");
  const body = JSON.parse(calls[1].init!.body as string);
  assertEquals(body.paid_on, "2026-05-20");
  assertEquals(body.mark_document_as_paid, true);
  assertEquals(body.send_thank_you_email, false);
});

Deno.test("FakturoidClient.findOrCreateSubject — returns existing when custom_id lookup hits", async () => {
  const { fn, calls } = makeFakeFetch([
    { status: 200, body: { access_token: "tok", expires_in: 7200, token_type: "Bearer" } },
    { status: 200, body: [{ id: 999, name: "Jan Novák", custom_id: "buyer@example.cz" }] },
  ]);
  const client = new FakturoidClient(CFG, fn);
  const subject = await client.findOrCreateSubject({
    name: "Jan Novák",
    email: "buyer@example.cz",
    country: "CZ",
    custom_id: "buyer@example.cz",
  });
  assertEquals(subject.id, 999);
  // Two calls: oauth + GET /subjects.json. No POST.
  assertEquals(calls.length, 2);
  assertEquals(calls[1].init?.method, "GET");
  assertEquals(
    calls[1].url,
    "https://app.fakturoid.cz/api/v3/accounts/test/subjects.json?custom_id=buyer%40example.cz",
  );
});

Deno.test("FakturoidClient.findOrCreateSubject — creates the contact when lookup returns empty", async () => {
  const { fn, calls } = makeFakeFetch([
    { status: 200, body: { access_token: "tok", expires_in: 7200, token_type: "Bearer" } },
    { status: 200, body: [] },
    { status: 201, body: { id: 555, name: "Jan Novák" } },
  ]);
  const client = new FakturoidClient(CFG, fn);
  const subject = await client.findOrCreateSubject({
    name: "Jan Novák",
    email: "buyer@example.cz",
    country: "CZ",
    custom_id: "buyer@example.cz",
  });
  assertEquals(subject.id, 555);
  // oauth + GET (miss) + POST.
  assertEquals(calls.length, 3);
  assertEquals(calls[1].init?.method, "GET");
  assertEquals(calls[2].init?.method, "POST");
  assertEquals(calls[2].url, "https://app.fakturoid.cz/api/v3/accounts/test/subjects.json");
  assertEquals(JSON.parse(calls[2].init!.body as string).name, "Jan Novák");
});

Deno.test("FakturoidClient.updateInvoice — PATCHes only the given fields", async () => {
  const { fn, calls } = makeFakeFetch([TOKEN, { status: 200, body: { ...DOCUMENT, subject_id: 9 } }]);
  const change = {
    subject_id: 9,
    client_name: "Acme s.r.o.", client_street: "Ulice 1", client_city: "Praha", client_zip: "11000", client_country: "CZ",
    client_registration_no: "27082440", client_vat_no: "",
  };
  assertEquals((await new FakturoidClient(CFG, fn).updateInvoice("42", change, 0)).subject_id, 9);
  assertEquals(calls[1].url, "https://app.fakturoid.cz/api/v3/accounts/test/invoices/42.json");
  assertEquals(calls[1].init?.method, "PATCH");
  assertEquals(JSON.parse(calls[1].init!.body as string), change);
});

Deno.test("FakturoidClient with persister — loads token from DB on first call", async () => {
  const { fn, calls } = makeFakeFetch([
    { status: 200, body: DOCUMENT },
  ]);
  const persister = {
    load: async () => ({ token: "tok_persisted", expiresAt: new Date(Date.now() + 7200_000) }),
    save: async () => {},
  };
  const client = new FakturoidClient(CFG, fn, { persister });
  await client.getInvoice("42");
  // Only one fetch: the invoice. No /oauth/token call because persister provided the token.
  assertEquals(calls.length, 1);
});

Deno.test("FakturoidClient with persister — saves new token after fetch", async () => {
  const { fn } = makeFakeFetch([
    { status: 200, body: { access_token: "tok_fresh", expires_in: 7200, token_type: "Bearer" } },
  ]);
  let savedToken: string | null = null;
  const persister = {
    load: async () => null,
    save: async (t: { token: string; expiresAt: Date }) => { savedToken = t.token; },
  };
  const client = new FakturoidClient(CFG, fn, { persister });
  await client.getToken();
  assertEquals(savedToken, "tok_fresh");
});
