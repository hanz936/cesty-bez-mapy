// The real index.ts and supabase-js; only fetch is replaced. The fake answers like PostgREST:
// it applies the filters, and single() with no row is an error.
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// index.ts starts a server on import; a test needs none.
Object.defineProperty(Deno, "serve", { value: () => {} });
const { handleGetDownloadUrl } = await import("./index.ts");

/** As long as a real one and with the same characters. */
const TOKEN = "aB3".repeat(16);
const EMAIL = "jana@example.com";
const guide = (id: string, order_id = "order") => ({ order_id, product_id: id, products: { id, title: `Guide ${id}`, pdf_url: `${id}.pdf` } });
const TRY_AGAIN = { error: "PDF se teď nepodařilo připravit. Zkus to prosím za chvíli znovu." };
const NO_PDF = { error: "Žádné PDF soubory nejsou dostupné ke stažení" };

/** The Sentry SDK leaves the timer of flush() running, which older versions of Deno report as a leak. */
const test = (name: string, fn: () => Promise<void>) => Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

type Row = Record<string, unknown>;
let tables: Record<string, Row[]>;
/** Tables that answer with an error. */
let down: string[];
/** Files that storage cannot sign; "*" is an outage. */
let unsigned: string[];
let sentry: string[];
/** Writes to the database: address after /rest/v1/ and body. */
let writes: [string, Row][];
let sentryDown: boolean;
/** Reports on their way to Sentry now, and the most at once. */
let sending: number;
let sendingMost: number;

const json = (body: unknown, status = 200) => Response.json(body, { status });

globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  const name = url.pathname.split("/").pop()!;
  if (url.host.endsWith("sentry.io")) {
    sendingMost = Math.max(sendingMost, ++sending);
    await new Promise((resolve) => setTimeout(resolve, 5));
    sending--;
    if (sentryDown) throw new TypeError("network");
    sentry.push(await req.text());
    return json({});
  }
  if (url.pathname.includes("/storage/v1/object/sign/")) {
    const bucket = name === "itinerary.pdf" ? "custom-itinerary-pdfs" : "products-pdfs";
    if (url.pathname.split("/").at(-2) !== bucket) throw new Error(`${name} is not in this bucket`);
    if (unsigned.includes("*")) return json({ message: "storage down" }, 500);
    if (unsigned.includes(name)) return json({ statusCode: "404", error: "not_found", message: "Object not found" }, 400);
    return json({ signedURL: `/object/sign/${name}?token=signed` });
  }
  if (req.method !== "GET") {
    writes.push([url.href.split("/rest/v1/")[1], await req.json()]);
    return json(null);
  }
  if (down.includes(name)) return json({ code: "XX000", message: `no answer from ${req.url}`, details: null, hint: null }, 500);
  const filters = [...url.searchParams].filter(([, value]) => value.startsWith("eq."));
  const rows = tables[name].filter((row) => filters.every(([column, value]) => `eq.${row[column]}` === value));
  if (!req.headers.get("accept")?.includes("vnd.pgrst.object")) return json(rows);
  return rows.length === 1 ? json(rows[0]) : json({ code: "PGRST116", message: `${rows.length} rows` }, 406);
};
const supabaseAdmin = createClient("http://supabase.test", "fake", { auth: { persistSession: false, autoRefreshToken: false } });

const productToken = { id: "row", token: TOKEN, asset_type: "product_pdf", order_id: "order", custom_itinerary_request_id: null, expires_at: null };
const itineraryToken = { ...productToken, asset_type: "custom_itinerary_pdf", order_id: null, custom_itinerary_request_id: "request" };
const itinerary = { id: "request", customer_email: EMAIL, final_pdf_url: "itinerary.pdf", form_data: { specific_destination: "Toskánsko" } };

function reset(token: Row = productToken) {
  // The second token, order and request belong to someone else.
  tables = {
    download_tokens: [token, { ...productToken, id: "other", token: "other" }],
    order_items: [guide("a"), guide("b"), guide("c", "other")],
    custom_itinerary_requests: [itinerary, { ...itinerary, id: "other" }],
  };
  down = [];
  unsigned = [];
  sentry = [];
  writes = [];
  sentryDown = false;
  sending = sendingMost = 0;
}

async function download(token = TOKEN) {
  Deno.env.set("SENTRY_DSN", "https://key@o1.ingest.sentry.io/1");
  try {
    const res = await handleGetDownloadUrl(
      new Request("http://localhost/get-download-url", { method: "POST", body: JSON.stringify({ token }) }),
      { supabaseAdmin },
    );
    return { status: res.status, body: await res.json() };
  } finally {
    Deno.env.delete("SENTRY_DSN");
  }
}

/** Reports sent to Sentry: message and fingerprint. */
const reports = () =>
  sentry.map((envelope) => {
    assertEquals([TOKEN, EMAIL, "Guide"].filter((secret) => envelope.includes(secret)), []);
    return JSON.parse(envelope.split("\n")[2]).fingerprint;
  });

test("both guides can be downloaded", async () => {
  reset();
  const { status, body } = await download();
  assertEquals(status, 200);
  assertEquals(body.downloads.map((d: Row) => d.product_id), ["a", "b"]);
  assertEquals([body.incomplete, body.expires_in], [false, 3600]);
  assertEquals(reports(), []);
  assertEquals(writes.map(([target, row]) => [target, Object.keys(row)]), [
    ["download_tokens?id=eq.row", ["last_downloaded_at"]],
    ["rpc/increment_download_count", ["token_id"]],
  ]);
  assertEquals(writes[1][1].token_id, "row");
});

test("a product that has no PDF does not make the order incomplete", async () => {
  reset();
  tables.order_items.push({ ...guide("d"), products: { id: "d", title: "Guide d", pdf_url: null } });
  const { status, body } = await download();
  assertEquals([status, body.downloads.length, body.incomplete], [200, 2, false]);
  assertEquals(reports(), []);
});

test("itinerary can be downloaded", async () => {
  reset(itineraryToken);
  const { status, body } = await download();
  assertEquals(status, 200);
  assertEquals(body.downloads.map((d: Row) => d.product_title), ["Toskánsko"]);
  assertEquals(reports(), []);
});

test("unknown token is 404, expired one is 410", async () => {
  reset();
  tables.download_tokens = [];
  assertEquals(await download(), { status: 404, body: { error: "Neplatný download token" } });
  reset({ ...productToken, expires_at: "2020-01-01T00:00:00Z" });
  assertEquals(await download(), { status: 410, body: { error: "Platnost odkazu ke stažení vypršela" } });
  assertEquals(reports(), []);
});

test("a text that cannot be a token is 404 without a query", async () => {
  reset();
  down = ["download_tokens"];
  for (const token of ["a\0b", "a".repeat(129), `${TOKEN}.`]) {
    assertEquals(await download(token), { status: 404, body: { error: "Neplatný download token" } });
  }
});

test("a failed query or signing is 500 with a text that asks to try again", async () => {
  const cases: [Row, string[], string[]][] = [
    [productToken, ["download_tokens"], []],
    [productToken, ["order_items"], []],
    [productToken, [], ["*"]],
    [productToken, [], ["a.pdf", "b.pdf"]],
    [itineraryToken, ["custom_itinerary_requests"], []],
    [itineraryToken, [], ["itinerary.pdf"]],
  ];
  for (const [token, tablesDown, files] of cases) {
    reset(token);
    [down, unsigned] = [tablesDown, files];
    assertEquals(await download(), { status: 500, body: TRY_AGAIN }, `${tablesDown} ${files}`);
  }
});

test("a failed query is logged with its table and code, without the token", async () => {
  reset();
  down = ["download_tokens"];
  const log: string[] = [];
  const original = console.error;
  console.error = (line: string) => log.push(line);
  try {
    await download();
  } finally {
    console.error = original;
  }
  assertEquals(log.map((line) => JSON.parse(line).message), ["download_tokens: XX000 no answer from http://supabase.test/rest/v1/download_tokens"]);
  assertEquals(log.join().includes(TOKEN), false);
});

test("one guide that cannot be signed does not block the other and is reported", async () => {
  reset();
  unsigned = ["b.pdf"];
  const { status, body } = await download();
  assertEquals(status, 200);
  assertEquals(body.downloads.map((d: Row) => d.product_id), ["a"]);
  assertEquals(body.incomplete, true);
  assertEquals(reports(), [["pdf_not_signed", "get-download-url", "b"]]);
});

test("every PDF that cannot be signed is reported on its own", async () => {
  reset();
  unsigned = ["*"];
  assertEquals((await download()).status, 500);
  assertEquals(reports(), [["pdf_not_signed", "get-download-url", "a"], ["pdf_not_signed", "get-download-url", "b"]]);
  // Together, so that an unreachable Sentry does not cost the customer a timeout for each PDF.
  assertEquals(sendingMost, 2);
  reset(itineraryToken);
  unsigned = ["*"];
  assertEquals((await download()).status, 500);
  assertEquals(reports(), [["pdf_not_signed", "get-download-url", "request"]]);
});

test("an unreachable Sentry does not take the other guides away", async () => {
  reset();
  unsigned = ["b.pdf"];
  sentryDown = true;
  assertEquals((await download()).status, 200);
});

test("a token without any PDF is 404 and is reported", async () => {
  reset();
  tables.order_items = [{ order_id: "order", product_id: "a", products: { id: "a", title: "Guide a", pdf_url: null } }];
  assertEquals(await download(), { status: 404, body: NO_PDF });
  assertEquals(reports(), [["download_without_pdf", "get-download-url", "order"]]);
  reset(itineraryToken);
  tables.custom_itinerary_requests = [{ ...itinerary, final_pdf_url: null }];
  assertEquals(await download(), { status: 404, body: NO_PDF });
  assertEquals(reports(), [["download_without_pdf", "get-download-url", "request"]]);
});
