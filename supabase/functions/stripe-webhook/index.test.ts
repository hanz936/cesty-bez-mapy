// Handler testy: skutečný index.ts i supabase-js, nahrazený je jen fetch (Stripe, Supabase,
// Resend, Sentry). Stripe klient si klíč i fetch bere při importu, proto env a fetch napřed
// a index.ts až přes await import().
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import Stripe from "https://esm.sh/stripe@22.2.0?target=denonext";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const GUIDE = "11111111-1111-4111-8111-111111111111";
const RETIRED = "22222222-2222-4222-8222-222222222222";
const ITINERARY = "33333333-3333-4333-8333-333333333333";
const USER = "a0000000-0000-4000-8000-000000000001";
const REQUEST = "d0000000-0000-4000-8000-00000000000a";
const SECRET = "whsec_test";

const PRODUCTS = [
  { id: GUIDE, title: "Průvodce", price: 100, vat_rate: 21, pdf_url: "guide.pdf", slug: "pruvodce", is_active: true },
  { id: RETIRED, title: "Vyřazený", price: 1490, vat_rate: 21, pdf_url: "retired.pdf", slug: "vyrazeny", is_active: false },
  { id: ITINERARY, title: "Itinerář na míru", price: 999, vat_rate: 21, pdf_url: null, slug: "itinerar-na-miru", is_active: true },
];

const line = (productId: string | null, czk: number, quantity = 1) => ({
  id: "li_1",
  quantity,
  amount_total: czk * 100,
  price: { id: "price_1", metadata: productId ? { supabase_product_id: productId } : {} },
});

const DEFAULTS = {
  type: "checkout.session.completed",
  event: {} as Record<string, unknown>, // co říká událost
  session: {} as Record<string, unknown>, // co o session řekne Stripe teď
  // product_ids nesly session starší pokladny; webhook je nečte.
  metadata: { is_company: "false", product_ids: GUIDE } as Record<string, string>,
  lines: [line(GUIDE, 100)],
  refunded: false,
  stripeFails: "" as "" | "session" | "lines",
  user: "exists" as "exists" | "deleted" | "unavailable",
  rpc: { status: 200, body: { order_id: "order-1", was_created: true, linked_request_ids: [] as string[] } as unknown },
};
let state = DEFAULTS;
// deno-lint-ignore no-explicit-any
let orders: any[] = [];
let mails: string[] = [];
let reports: string[] = [];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Platbu s charge vrací Stripe jen na vyžádání (`expand`), jinak je to pouhé ID. */
function currentSession(expanded = false) {
  const session: Record<string, unknown> = {
    id: "cs_test_1",
    object: "checkout.session",
    payment_status: "paid",
    payment_intent: "pi_1",
    amount_total: state.lines.reduce((sum, l) => sum + l.amount_total, 0),
    customer_details: { email: "customer@example.com", name: "Jana" },
    metadata: state.metadata,
    ...state.session,
  };
  if (expanded && session.payment_intent) {
    session.payment_intent = { id: session.payment_intent, latest_charge: { id: "ch_1", refunded: state.refunded } };
  }
  return session;
}

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.host === "api.stripe.com") {
    const lines = url.pathname.endsWith("/line_items");
    if (state.stripeFails === (lines ? "lines" : "session")) {
      return json({ error: { type: "invalid_request_error", message: "boom" } }, 400);
    }
    if (!lines) return json(currentSession(url.searchParams.get("expand[0]") === "payment_intent.latest_charge"));
    const limit = Number(url.searchParams.get("limit") ?? 10);
    return json({ object: "list", data: state.lines.slice(0, limit), has_more: state.lines.length > limit });
  }
  if (url.host.endsWith("sentry.io")) {
    reports.push(await req.text());
    return json({});
  }
  if (url.host === "api.resend.com") {
    mails.push((await req.json()).subject);
    return json({ id: "mail-1" });
  }
  if (url.pathname.startsWith("/auth/v1/admin/users/")) {
    if (state.user === "exists") return json({ id: USER });
    if (state.user === "unavailable") return json({ message: "down" }, 503);
    return new Response(JSON.stringify({ code: "user_not_found", message: "User not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json", "x-supabase-api-version": "2024-01-01" },
    });
  }
  if (url.pathname.endsWith("/rpc/create_order_with_items")) {
    orders.push((await req.json()).p_payload);
    return json(state.rpc.body, state.rpc.status);
  }
  if (url.pathname.endsWith("/products")) {
    return json(PRODUCTS.filter((p) =>
      url.searchParams.get("id")?.includes(p.id) && (p.is_active || !url.searchParams.has("is_active"))
    ));
  }
  if (url.pathname.endsWith("/orders") && state.type === "charge.refunded") return json({ message: "boom" }, 500);
  if (url.pathname.endsWith("/customers")) return json({ id: "customer-1", name: "Jana", email: "customer@example.com" });
  return json([]);
}

for (
  const [key, value] of Object.entries({
    STRIPE_SECRET_KEY: "sk_test_fake",
    STRIPE_WEBHOOK_SECRET: SECRET,
    RESEND_API_KEY: "re_fake",
    ADMIN_NOTIFICATION_EMAIL: "admin@example.com",
    SENTRY_DSN: "https://key@o1.ingest.sentry.io/1",
  })
) Deno.env.set(key, value);
globalThis.fetch = fakeFetch;
const { handleStripeWebhook } = await import("./index.ts");
const stripe = new Stripe("sk_test_fake");
const ctx = { supabaseAdmin: createClient("http://supabase.test", "fake", { auth: { persistSession: false } }) };

async function deliver(overrides: Partial<typeof DEFAULTS> = {}): Promise<number> {
  state = { ...DEFAULTS, ...overrides };
  orders = [];
  mails = [];
  reports = [];
  const body = JSON.stringify({
    id: "evt_1",
    object: "event",
    type: state.type,
    data: { object: { ...currentSession(), ...state.event } },
  });
  const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload: body, secret: SECRET });
  const res = await handleStripeWebhook(
    new Request("http://localhost/stripe-webhook", { method: "POST", body, headers: { "stripe-signature": signature } }),
    ctx,
  );
  await res.body?.cancel();
  return res.status;
}

/** Hlášení do Sentry: nese ID události, nikdy ID session. */
function assertReported(message: string) {
  assertEquals(reports.length, 1);
  assertEquals(reports[0].includes(message), true);
  assertEquals(reports[0].includes('"stripe_event_id":"evt_1"'), true);
  assertEquals(reports[0].includes("cs_test_1"), false);
}

Deno.test("order items come from the paid lines, not from the metadata", async () => {
  assertEquals(await deliver({ metadata: { is_company: "false", product_ids: `${GUIDE},${RETIRED}` } }), 200);
  assertEquals(orders.length, 1);
  assertEquals(orders[0].stripe_payment_id, "pi_1");
  assertEquals(orders[0].items, [{
    product_id: GUIDE,
    quantity: 1,
    price_at_purchase: 100,
    vat_rate_at_purchase: 21,
    custom_itinerary_request_id: null,
  }]);
  assertEquals(reports, []);
});

Deno.test("quantity and price are the paid ones even after a price change", async () => {
  assertEquals(await deliver({ lines: [line(GUIDE, 160, 2)] }), 200);
  assertEquals(orders[0].items[0].quantity, 2);
  assertEquals(orders[0].items[0].price_at_purchase, 80);
  assertEquals(orders[0].total_amount, 160);
});

Deno.test("a product no longer on sale is delivered when it was paid", async () => {
  assertEquals(await deliver({ lines: [line(RETIRED, 1490)] }), 200);
  assertEquals(orders[0].items[0].product_id, RETIRED);
  assertEquals(typeof orders[0].download_token, "string");
});

Deno.test("all lines are read, not only the first ten", async () => {
  assertEquals(await deliver({ lines: Array.from({ length: 12 }, () => line(GUIDE, 100)) }), 200);
  assertEquals(orders[0].items.length, 12);
});

Deno.test("an unpaid session creates nothing", async () => {
  assertEquals(await deliver({ session: { payment_status: "unpaid" } }), 200);
  assertEquals(orders, []);
  assertEquals(reports, []);
});

Deno.test("async_payment_succeeded creates the order", async () => {
  assertEquals(await deliver({ type: "checkout.session.async_payment_succeeded" }), 200);
  assertEquals(orders.length, 1);
});

Deno.test("the current payment status decides, not the snapshot in the event", async () => {
  assertEquals(await deliver({ event: { payment_status: "unpaid" } }), 200);
  assertEquals(orders.length, 1);
});

Deno.test("a session without a payment creates nothing and is reported", async () => {
  assertEquals(await deliver({ session: { payment_status: "no_payment_required" } }), 200);
  assertEquals(orders, []);
  assertReported("checkout_without_payment");
  assertEquals(await deliver({ session: { payment_intent: null } }), 200);
  assertEquals(orders, []);
  assertReported("checkout_without_payment");
});

Deno.test("a refunded payment creates nothing", async () => {
  assertEquals(await deliver({ refunded: true }), 200);
  assertEquals(orders, []);
  assertEquals(reports, []);
});

Deno.test("Stripe failures answer 500, create nothing and are reported", async () => {
  assertEquals(await deliver({ stripeFails: "session" }), 500);
  assertEquals(orders, []);
  assertReported("webhook_failed: session_load_failed");
  assertEquals(await deliver({ stripeFails: "lines" }), 500);
  assertEquals(orders, []);
  assertReported("webhook_failed: line_items_load_failed");
});

Deno.test("a paid line we cannot map answers 500 and creates nothing", async () => {
  assertEquals(await deliver({ lines: [line(GUIDE, 100), line(null, 50)] }), 500);
  assertEquals(orders, []);
  assertReported("webhook_failed: line_without_product");
  assertEquals(await deliver({ lines: [line(GUIDE, 100), line("99999999-9999-4999-8999-999999999999", 50)] }), 500);
  assertEquals(orders, []);
  assertReported("webhook_failed: product_missing");
});

Deno.test("an unknown line of a session our checkout did not create is ignored", async () => {
  assertEquals(await deliver({ metadata: {}, lines: [line(null, 50)] }), 200);
  assertEquals(orders, []);
  assertEquals(reports, []);
});

Deno.test("a database failure answers 500 and is reported", async () => {
  assertEquals(await deliver({ rpc: { status: 500, body: { message: "boom" } } }), 500);
  assertReported("webhook_failed: order_rpc_failed");
  assertEquals(mails, []);
  assertEquals(await deliver({ rpc: { status: 200, body: {} } }), 500);
  assertReported("webhook_failed: order_rpc_failed");
});

Deno.test("an unexpected exception answers 500 and is reported", async () => {
  // Pro ID, které není UUID, auth-js chybu nevrátí, ale vyhodí.
  assertEquals(await deliver({ metadata: { ...DEFAULTS.metadata, supabase_user_id: "x" } }), 500);
  assertEquals(orders, []);
  assertReported("webhook_failed: unexpected");
});

Deno.test("the order keeps the buyer unless the user no longer exists", async () => {
  const metadata = { ...DEFAULTS.metadata, supabase_user_id: USER };
  await deliver({ metadata });
  assertEquals(orders[0].auth_user_id, USER);
  await deliver({ metadata, user: "deleted" });
  assertEquals(orders[0].auth_user_id, null);
  await deliver({ metadata, user: "unavailable" });
  assertEquals(orders[0].auth_user_id, USER);
});

Deno.test("itinerary e-mails go out only for a linked request", async () => {
  const metadata = { ...DEFAULTS.metadata, custom_requests: JSON.stringify({ [ITINERARY]: REQUEST }) };
  const lines = [line(ITINERARY, 999)];
  const rpc = (linked: string[]) => ({ status: 200, body: { order_id: "order-1", was_created: true, linked_request_ids: linked } });

  assertEquals(await deliver({ metadata, lines, rpc: rpc([REQUEST]) }), 200);
  assertEquals(orders[0].items[0].custom_itinerary_request_id, REQUEST);
  assertEquals(mails.length, 2);
  assertEquals(mails[0].startsWith("Děkujeme za platbu"), true);
  assertEquals(mails[1].includes("ITINERÁŘ NA MÍRU"), true);
  assertEquals(reports, []);

  assertEquals(await deliver({ metadata, lines, rpc: rpc([]) }), 200);
  assertEquals(mails.length, 2);
  assertEquals(mails.some((subject) => subject.startsWith("Děkujeme za platbu") || subject.includes("ITINERÁŘ NA MÍRU")), false);
  assertReported("checkout_request_not_linked");
});

Deno.test("in a mixed cart the request stays with the itinerary", async () => {
  await deliver({
    metadata: { ...DEFAULTS.metadata, custom_requests: JSON.stringify({ [ITINERARY]: REQUEST }) },
    lines: [line(ITINERARY, 999), line(GUIDE, 100)],
    rpc: { status: 200, body: { order_id: "order-1", was_created: true, linked_request_ids: [REQUEST] } },
  });
  assertEquals(orders[0].items.map((item: { custom_itinerary_request_id: string | null }) => item.custom_itinerary_request_id), [REQUEST, null]);
  assertEquals(mails.length, 3); // potvrzení průvodce, přijatý itinerář, oznámení pro admina
});

Deno.test("unreadable request metadata do not stop a paid order", async () => {
  assertEquals(await deliver({ metadata: { ...DEFAULTS.metadata, custom_requests: "{" } }), 200);
  assertEquals(orders[0].items[0].custom_itinerary_request_id, null);
});

Deno.test("a payment without an e-mail still creates the order and tells the admin", async () => {
  assertEquals(await deliver({ session: { customer_details: null } }), 200);
  assertEquals(orders[0].customer_email, "");
  assertEquals(mails.length, 1);
});

Deno.test("a repeated event sends no e-mails", async () => {
  await deliver({ rpc: { status: 200, body: { order_id: "order-1", was_created: false, linked_request_ids: [] } } });
  assertEquals(orders.length, 1);
  assertEquals(mails, []);
});

Deno.test("a refund that cannot be stored answers 500 and is reported", async () => {
  assertEquals(await deliver({ type: "charge.refunded" }), 500);
  assertReported("webhook_failed: refund_update_failed");
});
