// Handler testy: skutečný index.ts i supabase-js, nahrazený je jen fetch (Fakturoid, Stripe, Supabase, Resend).
// Klienti si fetch a env berou při importu, proto env a fetch napřed a index.ts až přes await import().
import { assertEquals, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const ORDER = "11111111-1111-4111-8111-111111111111";
const LOCK_NOTE = "Doklad se právě zpracovává. Pokud to trvá déle než 10 minut, spusťte akci znovu.";
const COMPANY = {
  client_name: "Acme s.r.o.",
  client_street: "Václavské nám. 1",
  client_city: "Praha",
  client_zip: "11000",
  client_country: "CZ",
  client_registration_no: "27082440",
  client_vat_no: "CZ27082440",
};

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;
let order: Row;
let documents: Row[]; // doklady ve Fakturoidu
let contacts: Row[]; // kontakty ve Fakturoidu
let created: Row[]; // co přišlo na POST /invoices.json
let payments: { id: number; body: Row }[];
let mails: Row[];
let logs: Row[];
let fails: { create?: boolean; saveDocument?: boolean; mail?: string };
let refunded: boolean; // vrácená celá částka podle Stripe

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** PATCH /orders jako v PostgREST: podmínky a zápis proběhnou najednou. */
function patchOrder(url: URL, values: Row): Response {
  if (fails.saveDocument && ("fakturoid_storno_id" in values || "fakturoid_invoice_id" in values)) {
    return json({ message: "database is down" }, 500);
  }
  for (const [column, filter] of url.searchParams) {
    if (column === "select") continue;
    const [, operator, value] = filter.match(/^(eq|is|isdistinct)\.(.*)$/s) ?? [];
    if (!operator) throw new Error(`unexpected filter ${column}=${filter}`);
    const current = order[column];
    const matches = operator === "isdistinct" ? current !== value : operator === "is" ? current === null : current === value;
    if (!matches) return json([]);
  }
  order = { ...order, ...values, updated_at: new Date().toISOString() };
  return json([order]);
}

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const req = new Request(input, init);
  const url = new URL(req.url);
  const path = url.pathname;
  if (url.host === "api.stripe.com") {
    return json({ id: "pi_1", object: "payment_intent", latest_charge: { id: "ch_1", object: "charge", refunded } });
  }
  if (url.host === "api.resend.com") {
    const mail = await req.json();
    if (fails.mail && mail.subject.includes(fails.mail)) return json({ name: "validation_error", message: "mail refused" }, 422);
    mails.push(mail);
    return json({ id: "mail-1" });
  }
  if (url.host === "app.fakturoid.cz") {
    if (path.endsWith("/oauth/token")) return json({ access_token: "tok", expires_in: 7200, token_type: "Bearer" });
    if (path.endsWith("/download.pdf")) return new Response(new Uint8Array([37, 80, 68, 70]));
    if (path.endsWith("/subjects.json") && req.method === "GET") {
      return json(contacts.filter((c) => c.custom_id === url.searchParams.get("custom_id")));
    }
    if (path.endsWith("/subjects.json")) {
      contacts.push({ ...await req.json(), id: 7 + contacts.length });
      return json(contacts.at(-1), 201);
    }
    if (path.endsWith("/payments.json")) {
      payments.push({ id: Number(path.split("/").at(-2)), body: await req.json() });
      return json({}, 201);
    }
    if (path.endsWith("/invoices.json") && req.method === "GET") {
      return json(documents.filter((d) => d.custom_id === url.searchParams.get("custom_id")));
    }
    if (path.endsWith("/invoices.json")) {
      const { invoice } = await req.json();
      if (fails.create) return json({ errors: { lines: ["bad"] } }, 422);
      created.push(invoice);
      const id = 100 + documents.length;
      documents.push({ ...invoice, id, number: `FA-${id}`, status: "open", public_html_url: `https://f/${id}` });
      return json(documents.at(-1), 201);
    }
    const found = documents.find((d) => path.endsWith(`/invoices/${d.id}.json`));
    return found ? json(found) : json({}, 404);
  }
  if (path.endsWith("/orders")) return req.method === "PATCH" ? patchOrder(url, await req.json()) : json(order);
  if (path.endsWith("/order_items")) {
    return json([{ product_id: "p-1", quantity: 2, price_at_purchase: 499, vat_rate_at_purchase: 21, products: { title: "Průvodce" } }]);
  }
  if (path.endsWith("/integration_logs")) logs.push(await req.json());
  return json(req.headers.get("accept")?.includes("vnd.pgrst.object") ? null : []);
}

for (
  const [key, value] of Object.entries({
    STRIPE_SECRET_KEY: "sk_test_fake",
    RESEND_API_KEY: "re_fake",
    FAKTUROID_CLIENT_ID: "cid",
    FAKTUROID_CLIENT_SECRET: "csec",
    FAKTUROID_SLUG: "test",
    FAKTUROID_USER_AGENT: "Test (a@b.cz)",
    FAKTUROID_ALERTS_ENABLED: "true",
    FAKTUROID_ALERT_EMAIL: "alert@example.com",
  })
) Deno.env.set(key, value);
globalThis.fetch = fakeFetch;
const { handleCreateInvoice } = await import("./index.ts");
const ctx = {
  authMode: "secret",
  supabaseAdmin: createClient("http://supabase.test", "fake", { auth: { persistSession: false } }),
};

function reset(overrides: Row = {}) {
  order = {
    id: ORDER,
    customer_email: "customer@example.com",
    customer_name: "Jana",
    total_amount: 998,
    stripe_payment_id: "pi_1",
    status: "refunded",
    fakturoid_invoice_id: "42",
    fakturoid_invoice_number: "FA-42",
    fakturoid_invoice_url: "https://f/42",
    fakturoid_storno_id: null,
    fakturoid_storno_number: null,
    invoice_sent: true,
    invoice_sent_at: null,
    invoice_error: null,
    is_company: false,
    company_name: null,
    company_ico: null,
    company_dic: null,
    billing_street: null,
    billing_city: null,
    billing_zip: null,
    updated_at: "2026-12-01T10:00:00.000001+00:00",
    ...overrides,
  };
  documents = [{ id: 42, number: "FA-42", custom_id: ORDER, subject_id: 99, status: "paid", ...COMPANY }];
  contacts = [{ id: 7, name: "Jana", custom_id: "customer@example.com" }];
  created = [];
  payments = [];
  mails = [];
  logs = [];
  fails = {};
  refunded = true;
}

async function call(action: string): Promise<Row> {
  const req = new Request("http://localhost/create-invoice", {
    method: "POST",
    body: JSON.stringify({ order_id: ORDER, action }),
  });
  return await (await handleCreateInvoice(req, ctx)).json();
}

const NOT_INVOICED = { status: "completed", fakturoid_invoice_id: null, fakturoid_invoice_number: null, fakturoid_invoice_url: null };
const logged = (action: string) => logs.filter((l) => l.action === action).map((l) => l.status);

Deno.test("a full refund gets a paid storno with the customer of the original invoice", async () => {
  reset();
  assertEquals((await call("storno_invoice")).status, "stornoed");
  assertEquals(created.length, 1);
  assertEquals(created[0].lines, [{ name: "Průvodce", quantity: 2, unit_price: "-499", vat_rate: 0 }]);
  assertEquals(created[0].subject_id, 99);
  assertEquals(Object.fromEntries(Object.keys(COMPANY).map((key) => [key, created[0][key]])), COMPANY);
  assertEquals(payments.map((p) => p.id), [101]);
  assertEquals(order.fakturoid_storno_id, "101");
  assertEquals(order.fakturoid_storno_number, "FA-101");
  assertEquals(order.invoice_error, null);
  assertEquals(mails.length, 1);
});

Deno.test("two storno requests at once issue one document", async () => {
  reset();
  const statuses = (await Promise.all([call("storno_invoice"), call("storno_invoice")])).map((r) => r.status);
  assertEquals(statuses.sort(), ["busy", "stornoed"]);
  assertEquals(created.length, 1);
  assertEquals(mails.length, 1);
});

Deno.test("two invoice requests at once issue one document", async () => {
  reset(NOT_INVOICED);
  documents = [];
  const statuses = (await Promise.all([call("create"), call("create")])).map((r) => r.status);
  assertEquals(statuses.sort(), ["busy", "created"]);
  assertEquals(created.length, 1);
  assertEquals(order.fakturoid_invoice_id, "100");
  assertEquals(order.invoice_error, null);
});

Deno.test("a company order on a known e-mail is invoiced to the company", async () => {
  const company = {
    ...NOT_INVOICED,
    is_company: true,
    company_name: "Acme s.r.o.",
    company_ico: "27082440",
    company_dic: "CZ27082440",
    billing_street: "Václavské nám. 1",
    billing_city: "Praha",
    billing_zip: "11000",
  };
  reset(company);
  const invoiced = async (values: Row) => {
    order = { ...order, ...NOT_INVOICED, ...values };
    documents = [];
    assertEquals((await call("create")).status, "created");
    const { subject_id, client_name, client_registration_no } = created.at(-1)!;
    return { subject_id, client_name, client_registration_no };
  };
  const acme = { subject_id: 8, client_name: "Acme s.r.o.", client_registration_no: "27082440" };
  assertEquals(await invoiced({}), acme);
  assertEquals(contacts[1].registration_no, "27082440");
  assertEquals(await invoiced({ customer_email: "Customer@Example.com" }), acme); // stejný kontakt
  assertEquals(await invoiced({ is_company: false }), { subject_id: 7, client_name: "Jana", client_registration_no: "" });
  assertEquals(contacts.length, 2);
});

Deno.test("a storno that was issued but not saved is taken over, not issued again", async () => {
  reset();
  fails = { saveDocument: true };
  assertEquals((await call("storno_invoice")).status, "error");
  assertStringIncludes(order.invoice_error, "database is down");
  assertEquals(order.fakturoid_storno_id, null);

  fails = {};
  documents.at(-1)!.status = "paid";
  assertEquals((await call("storno_invoice")).status, "stornoed");
  assertEquals(created.length, 1);
  assertEquals(payments.length, 1); // převzatý doklad už zaplacený je
  assertEquals(order.fakturoid_storno_id, "101");
  assertEquals(order.invoice_error, null);
});

Deno.test("an invoice that was issued but not saved is taken over, not issued again", async () => {
  reset(NOT_INVOICED);
  documents = [];
  fails = { saveDocument: true };
  assertEquals((await call("create")).status, "error");
  fails = {};
  assertEquals((await call("retry")).status, "created");
  assertEquals(created.length, 1);
  assertEquals(order.fakturoid_invoice_id, "100");
});

Deno.test("a payment that was not refunded in full gets no storno", async () => {
  reset({ invoice_error: "starší chyba" });
  refunded = false;
  const body = await call("storno_invoice");
  assertEquals(body.status, "not_refunded");
  assertStringIncludes(body.error, "celá");
  assertEquals(created, []);
  assertEquals(order.invoice_error, "starší chyba");

  reset({ invoice_error: LOCK_NOTE }); // převzatý prošlý zámek se uvolní, nevrátí se
  refunded = false;
  assertEquals((await call("storno_invoice")).status, "not_refunded");
  assertEquals(order.invoice_error, null);
});

Deno.test("a failed storno is visible on the order and can be tried again", async () => {
  reset();
  fails = { create: true };
  assertEquals((await call("storno_invoice")).status, "error");
  assertStringIncludes(order.invoice_error, "422");
  assertEquals(logged("create_storno"), ["failed"]);
  fails = {};
  assertEquals((await call("storno_invoice")).status, "stornoed");
  assertEquals(order.invoice_error, null);
});

Deno.test("a storno e-mail that fails does not make the storno fail", async () => {
  reset();
  fails = { mail: "FA-101" };
  assertEquals((await call("storno_invoice")).status, "stornoed");
  assertEquals(logged("create_storno"), ["success"]);
  assertEquals(logged("send_storno"), ["failed"]);
  assertEquals(order.invoice_error, null);
  assertEquals(mails.map((m) => m.to), ["alert@example.com"]);
});

Deno.test("a lock left by a crashed run expires after ten minutes", async () => {
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
  reset({ invoice_error: LOCK_NOTE, updated_at: minutesAgo(9) });
  assertEquals((await call("storno_invoice")).status, "busy");
  assertEquals(created, []);

  reset({ invoice_error: LOCK_NOTE, updated_at: minutesAgo(11) });
  const statuses = (await Promise.all([call("storno_invoice"), call("storno_invoice")])).map((r) => r.status);
  assertEquals(statuses.sort(), ["busy", "stornoed"]);
  assertEquals(created.length, 1);
});
