// Handler testy: skutečný index.ts i supabase-js, nahrazený je jen fetch (Stripe, Supabase).
// Stripe klient si klíč i fetch bere při importu, proto env a fetch napřed a index.ts až
// přes await import() (stejně jako ve stripe-webhook/index.test.ts).
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const GUIDE = "11111111-1111-4111-8111-111111111111";
const RETIRED = "22222222-2222-4222-8222-222222222222";
const DELETED = "44444444-4444-4444-8444-444444444444";
const UNPRICED = "55555555-5555-4555-8555-555555555555";
const ITINERARY = "33333333-3333-4333-8333-333333333333";
const USER = "a0000000-0000-4000-8000-000000000001";
const OTHER = "b0000000-0000-4000-8000-000000000002";
const UNKNOWN = "66666666-6666-4666-8666-666666666666";
const REQUEST = "d0000000-0000-4000-8000-00000000000a";

const PRODUCTS = [
  { id: GUIDE, title: "Průvodce", slug: "pruvodce", stripe_price_id: "price_guide", is_active: true, is_deleted: false },
  { id: RETIRED, title: "Vyřazený", slug: "vyrazeny", stripe_price_id: "price_retired", is_active: false, is_deleted: false },
  { id: DELETED, title: "Smazaný", slug: "smazany", stripe_price_id: "price_deleted", is_active: true, is_deleted: true },
  { id: UNPRICED, title: "Bez ceny", slug: "bez-ceny", stripe_price_id: null, is_active: true, is_deleted: false },
  { id: ITINERARY, title: "Itinerář na míru", slug: "itinerar-na-miru", stripe_price_id: "price_itinerary", is_active: true, is_deleted: false },
];

const BILLING = {
  company_ico: "12345678",
  company_dic: "CZ12345678",
  company_name: "Firma s.r.o.",
  billing_street: "Ulice 1",
  billing_city: "Praha",
  billing_zip: "11000",
};
const VERIFY_AGAIN = "Žádost o itinerář se nepodařilo ověřit. Vyplň prosím dotazník znovu.";
const ALREADY_PAID = "Tahle žádost o itinerář už je zaplacená nebo uzavřená. Odeber ji prosím z košíku.";

let request = { id: REQUEST, auth_user_id: USER, status: "new", order_items: [] as { id: string }[] };
let requestLoadFails = false;
let rateLimited = false;
let sessions: URLSearchParams[] = [];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.host === "api.stripe.com") {
    sessions.push(new URLSearchParams(await req.text()));
    return json({ id: "cs_test_1", url: "https://checkout.stripe.test/1" });
  }
  if (url.pathname.endsWith("/rpc/check_rate_limit")) return json(!rateLimited);
  if (url.pathname.endsWith("/products")) {
    const matches = (column: "is_active" | "is_deleted", value: boolean) =>
      [null, `eq.${value}`].includes(url.searchParams.get(column));
    return json(PRODUCTS.filter((p) =>
      url.searchParams.get("id")?.includes(p.id) && matches("is_active", p.is_active) && matches("is_deleted", p.is_deleted)
    ));
  }
  if (url.pathname.endsWith("/custom_itinerary_requests")) {
    if (requestLoadFails) return json({ message: "boom" }, 500);
    // Jako Postgres: UUID bez ohledu na velikost písmen, cokoli jiného je chyba 22P02.
    const [id, owner] = ["id", "auth_user_id"].map((name) => url.searchParams.get(name)?.slice(3).toLowerCase() ?? "");
    if (![id, owner].every((value) => /^[0-9a-f-]{36}$/.test(value))) return json({ code: "22P02", message: "invalid uuid" }, 400);
    const mine = id === request.id && owner === request.auth_user_id;
    return json(mine ? [{ status: request.status, order_items: request.order_items }] : []);
  }
  return json([]);
}

Deno.env.set("STRIPE_SECRET_KEY", "sk_test_fake");
Deno.env.delete("SENTRY_DSN");
globalThis.fetch = fakeFetch;
const { handleCreateCheckoutSession } = await import("./index.ts");
const supabaseAdmin = createClient("http://supabase.test", "fake", { auth: { persistSession: false } });

type Item = { product_id: string; quantity?: number; custom_itinerary_request_id?: string | null };

async function checkout(line_items: Item[], { user = USER, mode = user ? "user" : "publishable", body = {} }: { user?: string | null; mode?: string; body?: Record<string, unknown> } = {}) {
  sessions = [];
  const res = await handleCreateCheckoutSession(
    new Request("http://localhost/create-checkout-session", {
      method: "POST",
      body: JSON.stringify({
        line_items,
        success_url: "http://localhost:5173/ok",
        cancel_url: "http://localhost:5173/kosik",
        ...body,
      }),
    }),
    { supabaseAdmin, authMode: mode, userClaims: user ? { id: user } : null },
  );
  return { status: res.status, body: await res.json() };
}

const itinerary = (requestId = REQUEST): Item[] => [{ product_id: ITINERARY, custom_itinerary_request_id: requestId }];

/** Odmítnutí: 400 s textem pro zákazníka a žádná platba ve Stripe. */
async function assertRefused(message: string, items: Item[], options?: Parameters<typeof checkout>[1]) {
  const { status, body } = await checkout(items, options);
  assertEquals([status, body.error, sessions.length], [400, message, 0]);
  return body;
}

Deno.test("the session holds the prices of the cart and no product ids in the metadata", async () => {
  // Web posílá u průvodce žádost jako null.
  const { status } = await checkout([{ product_id: GUIDE, quantity: 2, custom_itinerary_request_id: null }]);
  assertEquals(status, 200);
  assertEquals(sessions[0].get("line_items[0][price]"), "price_guide");
  assertEquals(sessions[0].get("line_items[0][quantity]"), "2");
  assertEquals(sessions[0].get("metadata[supabase_user_id]"), USER);
  assertEquals(sessions[0].get("metadata[is_company]"), "false");
  assertEquals(sessions[0].has("metadata[product_ids]"), false);
  assertEquals(sessions[0].has("metadata[custom_requests]"), false);
});

Deno.test("a product without a Stripe price is our error, not the customer's", async () => {
  assertEquals((await checkout([{ product_id: UNPRICED }])).status, 500);
  assertEquals(sessions, []);
});

Deno.test("a return address outside the shop is refused", async () => {
  for (const name of ["success_url", "cancel_url"]) {
    await assertRefused("Nepovolená URL adresa", [{ product_id: GUIDE }], { body: { [name]: "https://example.com/" } });
  }
});

Deno.test("a cart with an unavailable product is refused and says which one", async () => {
  const body = await assertRefused(
    "Některé položky košíku už nejsou v prodeji. Odeber je prosím a zkus to znovu.",
    [{ product_id: GUIDE }, { product_id: RETIRED }, { product_id: DELETED }, { product_id: UNKNOWN }],
  );
  assertEquals(body.unavailable_product_ids, [RETIRED, DELETED, UNKNOWN]);
});

Deno.test("the same product twice is refused", async () => {
  await assertRefused("Každý produkt může být v košíku jen jednou.", [{ product_id: GUIDE }, { product_id: GUIDE }]);
});

Deno.test("incomplete billing fields are refused in Czech", async () => {
  await assertRefused("Vyplň prosím všechny fakturační údaje.", [{ product_id: GUIDE }], {
    body: { billing: { is_company: true } },
  });
  for (const field of ["company_ico", "company_name", "billing_street", "billing_city", "billing_zip"]) {
    await assertRefused("Vyplň prosím všechny fakturační údaje.", [{ product_id: GUIDE }], {
      body: { billing: { is_company: true, ...BILLING, [field]: "" } },
    });
  }
  const { company_dic: _, ...withoutDic } = BILLING; // DIČ je nepovinné
  const { status } = await checkout([{ product_id: GUIDE }], { body: { billing: { is_company: true, ...withoutDic } } });
  assertEquals(status, 200);
});

Deno.test("the caller's own open request passes", async () => {
  for (const status of ["new", "in_progress"]) {
    request = { ...request, status };
    assertEquals((await checkout([{ product_id: GUIDE, quantity: 2 }, ...itinerary()])).status, 200);
    const quantities = Object.fromEntries(
      [0, 1].map((i) => [sessions[0].get(`line_items[${i}][price]`), sessions[0].get(`line_items[${i}][quantity]`)]),
    );
    assertEquals(quantities, { price_guide: "2", price_itinerary: "1" });
    assertEquals(JSON.parse(sessions[0].get("metadata[custom_requests]")!), { [ITINERARY]: REQUEST });
  }
  request = { ...request, status: "new" };
});

Deno.test("a request that cannot be verified is refused", async () => {
  await assertRefused(VERIFY_AGAIN, itinerary("d0000000-0000-4000-8000-0000000000ff")); // neexistuje
  await assertRefused(VERIFY_AGAIN, itinerary("neni-uuid"));
  await assertRefused(VERIFY_AGAIN, itinerary([REQUEST] as unknown as string)); // pole místo textu
  await assertRefused(VERIFY_AGAIN, itinerary(REQUEST.toUpperCase())); // databáze ID vrací malými písmeny
  await assertRefused(VERIFY_AGAIN, itinerary(), { user: OTHER });
  await assertRefused(VERIFY_AGAIN, itinerary(), { user: null });
  await assertRefused(VERIFY_AGAIN, [{ product_id: GUIDE, custom_itinerary_request_id: REQUEST }]);
  // itinerář bez žádosti
  for (const id of [undefined, null, ""]) {
    await assertRefused(VERIFY_AGAIN, [{ product_id: ITINERARY, custom_itinerary_request_id: id }]);
  }
  await assertRefused(VERIFY_AGAIN, [{ product_id: GUIDE }, { product_id: ITINERARY }]);
});

Deno.test("a paid or closed request is refused", async () => {
  const open = request;
  for (const status of ["paid", "completed", "cancelled"]) {
    request = { ...open, status };
    await assertRefused(ALREADY_PAID, itinerary());
  }
  request = { ...open, order_items: [{ id: "item-1" }] };
  await assertRefused(ALREADY_PAID, itinerary());
  request = open;
});

Deno.test("a request that cannot be loaded answers 500 without a payment", async () => {
  requestLoadFails = true;
  const { status } = await checkout(itinerary());
  requestLoadFails = false;
  assertEquals([status, sessions.length], [500, 0]);
});

Deno.test("a quantity outside 1 to 10 is refused", async () => {
  for (const quantity of [0, 11, 1.5]) {
    await assertRefused("Neplatné množství položky (povoleno 1–10)", [{ product_id: GUIDE, quantity }]);
  }
});

Deno.test("too many requests answer 429 without a payment", async () => {
  rateLimited = true;
  const { status, body } = await checkout([{ product_id: GUIDE }]);
  rateLimited = false;
  assertEquals([status, body.error, sessions.length], [429, "Příliš mnoho požadavků, zkus to prosím za chvíli.", 0]);
});

Deno.test("the billing fields of a company reach the metadata", async () => {
  await checkout([{ product_id: GUIDE }], { body: { billing: { is_company: true, ...BILLING } } });
  for (const [name, value] of Object.entries({ is_company: "true", ...BILLING })) {
    assertEquals(sessions[0].get(`metadata[${name}]`), value);
  }
});

Deno.test("the user id is taken only in the auth mode user", async () => {
  assertEquals((await checkout([{ product_id: GUIDE }], { mode: "publishable" })).status, 200);
  assertEquals(sessions[0].has("metadata[supabase_user_id]"), false);
});

const INVALID_DETAILS = "Některý z údajů je neplatný nebo příliš dlouhý.";
const LONG = "a".repeat(501);

Deno.test("a detail Stripe cannot take as metadata is refused", async () => {
  const company = (field: string, value: unknown) => ({ billing: { is_company: true, ...BILLING, [field]: value } });
  for (const body of [
    { customer_name: LONG },
    { customer_name: { first: "Jana" } },
    { customer_name: ["Jana"] },
    { marketing_consent: true, privacy_policy_version: LONG },
    { marketing_consent: true, privacy_policy_version: { version: 5 } },
    ...Object.keys(BILLING).map((field) => company(field, LONG)),
    company("company_dic", false),
    company("billing_city", { name: "Praha" }),
  ]) {
    await assertRefused(INVALID_DETAILS, [{ product_id: GUIDE }], { body });
  }
});

Deno.test("a postcode that is a number, as the company register sends it, reaches Stripe", async () => {
  const { status } = await checkout([{ product_id: GUIDE }], { body: { billing: { is_company: true, ...BILLING, billing_zip: 17000 } } });
  assertEquals([status, sessions[0]?.get("metadata[billing_zip]")], [200, "17000"]);
});

Deno.test("an e-mail Stripe cannot take is refused", async () => {
  for (const customer_email of [5, 0, ["jana@example.com"], "jana", `${LONG}@example.com`]) {
    await assertRefused(INVALID_DETAILS, [{ product_id: GUIDE }], { body: { customer_email } });
  }
});

Deno.test("a name of 500 characters and a correct e-mail reach Stripe", async () => {
  const customer_name = "a".repeat(500);
  const { status } = await checkout([{ product_id: GUIDE }], { body: { customer_name, customer_email: "jana@example.com" } });
  assertEquals(status, 200);
  assertEquals(sessions[0].get("metadata[customer_name]"), customer_name);
  assertEquals(sessions[0].get("customer_email"), "jana@example.com");
});

Deno.test("an empty e-mail is left for Stripe to collect", async () => {
  for (const customer_email of ["", null]) {
    assertEquals((await checkout([{ product_id: GUIDE }], { body: { customer_email } })).status, 200);
    assertEquals(sessions[0].has("customer_email"), false);
  }
});
