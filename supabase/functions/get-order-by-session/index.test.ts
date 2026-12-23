// The real index.ts, Stripe SDK and supabase-js; only fetch is replaced and applies the filters. The Stripe client takes
// its key and fetch on import, so both come first and index.ts follows through await import().
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const EMAIL = "jana@example.com";
const PAYMENT_UNKNOWN = { error: "Stav platby se teď nepodařilo ověřit. Neplať prosím znovu a zkus to za minutu." };
const PAID_NOT_LOADED = { error: "Platba proběhla v pořádku, jen objednávku se teď nepodařilo načíst. Zkus to prosím znovu za minutu." };

type Row = Record<string, unknown>;
let tables: Record<string, Row[]>;
/** Tables that answer with an error. */
let down: string[];
let stripe: { status: number; body: unknown };

// stripe-should-retry: the SDK would otherwise wait and repeat a failed request.
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "stripe-should-retry": "false" } });

globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.host === "api.stripe.com") return Promise.resolve(json(stripe.body, stripe.status));
  const name = url.pathname.split("/").pop()!;
  if (down.includes(name)) return Promise.resolve(json({ code: "XX000", message: "db down", details: null, hint: null }, 500));
  const filters = [...url.searchParams].filter(([, value]) => value.startsWith("eq."));
  const rows = tables[name].filter((row) => filters.every(([column, value]) => `eq.${row[column]}` === value));
  const [column, direction] = url.searchParams.get("order")?.split(".") ?? [];
  if (column) rows.sort((a, b) => String(a[column]).localeCompare(String(b[column])) * (direction === "desc" ? -1 : 1));
  rows.splice(Number(url.searchParams.get("limit") ?? rows.length));
  if (!req.headers.get("accept")?.includes("vnd.pgrst.object")) return Promise.resolve(json(rows));
  return Promise.resolve(rows.length === 1 ? json(rows[0]) : json({ code: "PGRST116", message: `${rows.length} rows` }, 406));
};
Deno.env.set("STRIPE_SECRET_KEY", "sk_test_fake");
Deno.env.delete("SENTRY_DSN");
// index.ts starts a server on import; a test needs none.
Object.defineProperty(Deno, "serve", { value: () => {} });
const { handleGetOrderBySession } = await import("./index.ts");
const supabaseAdmin = createClient("http://supabase.test", "fake", { auth: { persistSession: false, autoRefreshToken: false } });

function reset() {
  stripe = {
    status: 200,
    body: { id: "cs_test_1", object: "checkout.session", payment_status: "paid", payment_intent: "pi_1", customer_details: { email: EMAIL } },
  };
  // The second order belongs to someone else, although with the same e-mail.
  const order = { id: "order", stripe_payment_id: "pi_1", customer_email: EMAIL, customer_name: "Jana", total_amount: 100, status: "completed", created_at: "2026-12-23" };
  const token = { order_id: "order", token: "token", expires_at: null, created_at: "2026-12-23" };
  const item = { order_id: "order", id: "item", quantity: 1, price_at_purchase: 100, products: { id: "a", title: "Guide", duration: null, image_url: null, pdf_url: "a.pdf" } };
  tables = {
    orders: [order, { ...order, id: "other", stripe_payment_id: "pi_2" }],
    download_tokens: [token, { ...token, order_id: "other", token: "other", created_at: "2026-12-24" }],
    order_items: [item, { ...item, order_id: "other", id: "other" }],
  };
  down = [];
}

async function lookUp() {
  const res = await handleGetOrderBySession(
    new Request("http://localhost/get-order-by-session", { method: "POST", body: JSON.stringify({ session_id: "cs_test_1" }) }),
    { supabaseAdmin },
  );
  return { status: res.status, body: await res.json() };
}

Deno.test("paid order comes with its items and token", async () => {
  reset();
  const { status, body } = await lookUp();
  assertEquals([status, body.status, body.order.items.length, body.download_token], [200, "completed", 1, "token"]);
});

Deno.test("an unpaid session gets no order", async () => {
  reset();
  stripe.body = { ...(stripe.body as Row), payment_status: "unpaid" };
  assertEquals(await lookUp(), { status: 200, body: { status: "pending", message: "Platba ještě nebyla dokončena" } });
});

Deno.test("a silent Stripe is given up after 5 seconds", async () => {
  reset();
  const limits: unknown[] = [];
  const { setTimeout } = globalThis;
  globalThis.setTimeout = ((run: () => void, ms?: number) => (limits.push(ms), setTimeout(run, ms))) as typeof setTimeout;
  try {
    await lookUp();
  } finally {
    globalThis.setTimeout = setTimeout;
  }
  assertEquals(limits, [5000]);
});

Deno.test("404 only when Stripe refuses the session ID itself", async () => {
  const cases: [number, Row, number, unknown][] = [
    [404, { type: "invalid_request_error", code: "resource_missing", message: "No such checkout.session" }, 404, { error: "Neplatná platební session" }],
    [400, { type: "invalid_request_error", message: "Invalid string: must be at most 66 characters" }, 404, { error: "Neplatná platební session" }],
    [401, { type: "invalid_request_error", message: "Invalid API Key" }, 500, PAYMENT_UNKNOWN],
    [403, { type: "invalid_request_error", message: "No permission" }, 500, PAYMENT_UNKNOWN],
    [429, { type: "invalid_request_error", code: "rate_limit", message: "Too many requests" }, 500, PAYMENT_UNKNOWN],
    [500, { type: "api_error", message: "Stripe is down" }, 500, PAYMENT_UNKNOWN],
  ];
  for (const [stripeStatus, error, status, body] of cases) {
    reset();
    stripe = { status: stripeStatus, body: { error } };
    assertEquals(await lookUp(), { status, body }, `Stripe ${stripeStatus}`);
  }
});

Deno.test("a failed query says that the payment went through", async () => {
  for (const table of ["orders", "download_tokens", "order_items"]) {
    reset();
    down = [table];
    assertEquals(await lookUp(), { status: 500, body: PAID_NOT_LOADED }, table);
  }
});

Deno.test("an order that is not there yet is still being processed", async () => {
  reset();
  tables.orders = [];
  assertEquals(await lookUp(), { status: 200, body: { status: "processing", message: "Objednávka se právě zpracovává" } });
});

Deno.test("an order without a token is complete", async () => {
  reset();
  tables.download_tokens = [];
  const { status, body } = await lookUp();
  assertEquals([status, body.status, body.download_token], [200, "completed", null]);
});

Deno.test("the newest of two tokens is used", async () => {
  reset();
  tables.download_tokens = [
    { order_id: "order", token: "old", expires_at: null, created_at: "2026-12-01" },
    { order_id: "order", token: "new", expires_at: null, created_at: "2026-12-23" },
  ];
  assertEquals((await lookUp()).body.download_token, "new");
});
