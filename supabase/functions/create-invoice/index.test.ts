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
let events: string[]; // pořadí úpravy faktury, čekání a stažení PDF
let fails: { create?: boolean; saveDocument?: boolean; mail?: string; update?: number; log?: boolean };
let refunded: boolean; // vrácená celá částka podle Stripe
let beforeLock: () => void; // co se stane mezi načtením objednávky a zámkem

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** PATCH /orders jako v PostgREST: podmínky a zápis proběhnou najednou. */
function patchOrder(url: URL, values: Row): Response {
  if (fails.saveDocument && ["fakturoid_storno_id", "fakturoid_invoice_id", "is_company"].some((key) => key in values)) {
    return json({ message: "database is down" }, 500);
  }
  for (const [column, filter] of url.searchParams) {
    if (column === "select") continue;
    const [, operator, value] = filter.match(/^(eq|neq|is|isdistinct)\.(.*)$/s) ?? [];
    if (!operator) throw new Error(`unexpected filter ${column}=${filter}`);
    const current = order[column];
    const matches = operator === "isdistinct" || operator === "neq" ? current !== value : operator === "is" ? current === null : current === value;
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
    if (path.endsWith("/download.pdf")) {
      events.push("pdf");
      return new Response(new Uint8Array([37, 80, 68, 70]));
    }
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
    if (found && req.method === "PATCH") {
      if (fails.update === 403) return json({ error: "document_locked", error_description: "Document first needs to be unlocked" }, 403);
      if (fails.update === 422) return json({ errors: { client_vat_no: ["bad"] } }, 422);
      if (fails.update === 402) return json({ error: "blocked_account" }, 402);
      events.push("update");
      Object.assign(found, await req.json());
      if (fails.update) return json({}, fails.update); // změna prošla, odpověď se ztratila
    }
    return found ? json(found) : json({}, 404);
  }
  if (path.endsWith("/orders")) return req.method === "PATCH" ? patchOrder(url, await req.json()) : json(order);
  if (path.endsWith("/order_items")) {
    beforeLock();
    return json([{ product_id: "p-1", quantity: 2, price_at_purchase: 499, vat_rate_at_purchase: 21, products: { title: "Průvodce" } }]);
  }
  if (path.endsWith("/integration_logs")) {
    if (fails.log) return json({ message: "log is down" }, 500);
    if (req.method === "PATCH") {
      return json(Object.assign(logs.find((l) => `eq.${l.id}` === url.searchParams.get("id"))!, await req.json()));
    }
    logs.push({ id: crypto.randomUUID(), ...await req.json() });
    return json(logs.at(-1), 201);
  }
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
const realSetTimeout = globalThis.setTimeout;
// Čekání ve funkci se jen zapíše a proběhne hned.
// deno-lint-ignore no-explicit-any
(globalThis as any).setTimeout = (fn: () => void, ms = 0) => {
  events?.push(`wait ${ms}`);
  return realSetTimeout(fn, 0);
};
const { handleCreateInvoice } = await import("./index.ts");
const ctx = {
  authMode: "secret",
  userClaims: { id: "admin-1", email: "admin@example.com" },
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
  events = [];
  fails = {};
  refunded = true;
  beforeLock = () => {};
}

async function call(action: string, extra: Row = {}): Promise<Row> {
  const req = new Request("http://localhost/create-invoice", {
    method: "POST",
    body: JSON.stringify({ order_id: ORDER, action, ...extra }),
  });
  return await (await handleCreateInvoice(req, ctx)).json();
}

const NOT_INVOICED = { status: "completed", fakturoid_invoice_id: null, fakturoid_invoice_number: null, fakturoid_invoice_url: null };
const ACME = {
  is_company: true,
  company_name: "Acme s.r.o.",
  company_ico: "27082440",
  company_dic: "CZ27082440",
  billing_street: "Václavské nám. 1",
  billing_city: "Praha",
  billing_zip: "11000",
};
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
  assertEquals(statuses.sort(), ["already_stornoed", "stornoed"]);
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
  reset({ ...NOT_INVOICED, ...ACME });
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

  reset({ invoice_error: LOCK_NOTE }); // převzatý prošlý zámek se uvolní, ale zůstane po něm varování
  refunded = false;
  assertEquals((await call("storno_invoice")).status, "not_refunded");
  assertEquals(order.invoice_error, UNFINISHED);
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
  // Storno z webhooku nikdo další nezopakuje, proto se o něm admin musí dozvědět.
  assertEquals(events.filter((e) => e === "wait 5000").length, 11);
  assertEquals(logged("create_storno"), ["failed"]);
  assertEquals(mails.map((m) => m.to), ["alert@example.com"]);

  reset({ invoice_error: LOCK_NOTE, updated_at: minutesAgo(11) });
  const statuses = (await Promise.all([call("storno_invoice"), call("storno_invoice")])).map((r) => r.status);
  assertEquals(statuses.sort(), ["already_stornoed", "stornoed"]);
  assertEquals(created.length, 1);
});

const PERSON = {
  client_name: "Jana",
  client_street: "",
  client_city: "",
  client_zip: "",
  client_country: "CZ",
  client_registration_no: "",
  client_vat_no: "",
};
const UNFINISHED = "Úprava faktury možná nedoběhla. Uložte fakturační údaje znovu.";
const editBilling = (billing: unknown = ACME, updated_at = order.updated_at) => call("update_billing", { billing, updated_at });
const billingOf = (row: Row) => Object.fromEntries(Object.keys(ACME).map((key) => [key, row[key]]));

/** Zaplacená faktura na osobu, na kterou chce zákazník doplnit firmu. */
function resetPersonInvoice(overrides: Row = {}) {
  reset({ status: "completed", ...overrides });
  documents = [{ id: 42, number: "FA-42", custom_id: ORDER, subject_id: 7, status: "paid", lines: ["2× Průvodce"], ...PERSON }];
}

Deno.test("a billing edit corrects the same invoice and sends it again", async () => {
  resetPersonInvoice();
  const before = { ...documents[0] };
  assertEquals(await editBilling(), { status: "invoice_updated", email_sent: true });
  assertEquals(documents, [{ ...before, subject_id: 8, ...COMPANY }]); // jen odběratel, číslo i položky zůstaly
  assertEquals(contacts[1].custom_id, "customer@example.com:27082440");
  assertEquals(billingOf(order), ACME);
  assertEquals(order.fakturoid_invoice_id, "42");
  assertEquals(order.invoice_error, null);
  assertEquals(events, ["update", "wait 2000", "pdf"]); // hned po úpravě může Fakturoid vydat staré PDF

  assertEquals(mails.map((m) => m.subject), ["Opravená faktura FA-42"]);
  assertStringIncludes(mails[0].html, "nahrazuje předchozí verzi");
  assertEquals(mails[0].attachments[0].filename, "faktura-FA-42-opravena.pdf");

  const [log] = logs;
  assertEquals([log.action, log.status], ["update_invoice", "success"]);
  assertEquals(log.metadata, {
    order_id: ORDER,
    changed_by: { id: "admin-1", email: "admin@example.com" },
    before,
    after: documents[0],
  });
});

Deno.test("a company changed to a person leaves no company details behind", async () => {
  reset({ status: "completed", ...ACME });
  assertEquals((await editBilling({ ...ACME, is_company: false })).status, "invoice_updated");
  assertEquals(Object.fromEntries(Object.keys(PERSON).map((key) => [key, documents[0][key]])), PERSON);
  assertEquals(documents[0].subject_id, 7);
  assertEquals(billingOf(order), {
    is_company: false,
    company_name: null,
    company_ico: null,
    company_dic: null,
    billing_street: null,
    billing_city: null,
    billing_zip: null,
  });
});

Deno.test("wrong billing details change nothing", async () => {
  for (
    const billing of [
      undefined,
      null,
      "text",
      {},
      { ...ACME, is_company: "true" },
      { ...ACME, company_name: " " },
      { ...ACME, billing_zip: null },
      { ...ACME, company_ico: "27082441" },
      { ...ACME, company_dic: 27082440 },
      { ...ACME, billing_city: "x".repeat(201) },
    ]
  ) {
    resetPersonInvoice();
    const before = { ...order };
    const body = await call("update_billing", { billing, updated_at: order.updated_at });
    assertEquals([body.status, typeof body.error], ["invalid", "string"], JSON.stringify(billing));
    assertEquals([order, events, logs], [before, [], []]);
  }
});

Deno.test("billing details are trimmed and VAT number is optional", async () => {
  resetPersonInvoice();
  await editBilling({ ...ACME, company_name: " Acme s.r.o. ", company_dic: "" });
  assertEquals([order.company_name, order.company_dic], ["Acme s.r.o.", null]);
  assertEquals([documents[0].client_name, documents[0].client_vat_no], ["Acme s.r.o.", ""]);
});

Deno.test("an order changed since the dialog was opened is not overwritten", async () => {
  resetPersonInvoice();
  assertEquals((await editBilling(ACME, "2026-11-30T10:00:00+00:00")).status, "changed");
  assertEquals([order.is_company, events], [false, []]);

  beforeLock = () => order = { ...order, updated_at: "2026-12-01T10:00:01+00:00" };
  assertEquals((await editBilling()).status, "busy");
  assertEquals([order.is_company, order.invoice_error, events], [false, null, []]);
});

Deno.test("an invoice with a storno cannot be edited", async () => {
  resetPersonInvoice({ fakturoid_storno_id: "101" });
  assertEquals((await editBilling()).status, "has_storno");
  assertEquals([order.is_company, events], [false, []]);
});

Deno.test("a refund during a billing edit still gets its storno, with the corrected customer", async () => {
  resetPersonInvoice();
  const edit = editBilling();
  while (order.invoice_error !== LOCK_NOTE) await Promise.resolve();
  order = { ...order, status: "refunded" }; // webhook
  assertEquals((await call("storno_invoice")).status, "stornoed");
  assertEquals((await edit).status, "invoice_updated");
  assertEquals([order.fakturoid_storno_id, order.company_ico, order.invoice_error], ["101", "27082440", null]);
  assertEquals(created[0].client_registration_no, "27082440");
});

Deno.test("a storno after an unfinished edit takes the customer from the invoice to the order", async () => {
  const PERSONAL = Object.fromEntries(Object.keys(ACME).map((key) => [key, key === "is_company" ? false : null]));
  for (
    const [inOrder, onInvoice, expected] of [
      [PERSONAL, COMPANY, ACME],
      [ACME, PERSON, PERSONAL],
      [PERSONAL, { ...COMPANY, client_street: null, client_vat_no: null }, { ...ACME, billing_street: "", company_dic: null }],
    ]
  ) {
    resetPersonInvoice({ status: "refunded", invoice_error: UNFINISHED, ...inOrder });
    Object.assign(documents[0], onInvoice);
    assertEquals((await call("storno_invoice")).status, "stornoed");
    assertEquals(billingOf(order), expected);
  }

  // Bez nedokončené úpravy platí objednávka: na starší faktuře mohla firma chybět.
  resetPersonInvoice({ status: "refunded", ...ACME });
  assertEquals((await call("storno_invoice")).status, "stornoed");
  assertEquals(billingOf(order), ACME);
});

Deno.test("the warning of a crashed run stays until the edit is really done", async () => {
  resetPersonInvoice({ invoice_error: LOCK_NOTE }); // předchozí běh spadl, faktura už může být změněná
  fails = { log: true };
  assertEquals((await editBilling()).status, "not_updated");
  assertEquals(order.invoice_error, UNFINISHED);
  fails = {};
  assertEquals((await editBilling()).status, "invoice_updated");
  assertEquals(order.invoice_error, null);
});

Deno.test("only an admin may change anything", async () => {
  for (const action of ["create", "resend_email", "storno_invoice", "update_billing"]) {
    resetPersonInvoice();
    const before = { ...order };
    const req = new Request("http://localhost/create-invoice", {
      method: "POST",
      body: JSON.stringify({ order_id: ORDER, action, billing: ACME, updated_at: order.updated_at }),
    });
    const customer = { ...ctx, authMode: "user", supabase: { rpc: () => Promise.resolve({ data: false }) } };
    assertEquals((await handleCreateInvoice(req, customer)).status, 403);
    assertEquals([order, documents.length, mails], [before, 1, []]);
  }
});

Deno.test("a change refused by Fakturoid leaves the order as it was", async () => {
  for (const [update, text] of [[403, "zamčená"], [422, "IČO"], [402, "stav účtu"]] as const) {
    resetPersonInvoice({ invoice_error: "starší chyba" });
    fails = { update };
    const body = await editBilling();
    assertEquals([body.status, body.updated_at], ["not_updated", order.updated_at]); // další pokus projde ze stejného okna
    assertStringIncludes(body.error, text);
    assertEquals(body.error.includes(String(update)), false); // SEC-07: bez surové odpovědi Fakturoidu
    assertEquals([order.is_company, order.invoice_error], [false, "starší chyba"]);
    assertEquals(logged("update_invoice"), ["failed"]);
    assertStringIncludes(logs[0].error_message, String(update));
    assertEquals(mails.filter((m) => m.to !== "alert@example.com"), []);
  }
});

Deno.test("an edit with an unknown result says so and saving again fixes it", async () => {
  for (const failure of [{ update: 500 }, { saveDocument: true }]) {
    resetPersonInvoice();
    fails = failure;
    assertEquals(await editBilling(), { status: "error", error: UNFINISHED, updated_at: order.updated_at });
    assertEquals([order.is_company, order.invoice_error], [false, UNFINISHED]);
    assertEquals(logged("update_invoice"), ["failed"]);
    assertEquals(mails.map((m) => m.to), ["alert@example.com"]);

    fails = {};
    assertEquals((await editBilling()).status, "invoice_updated");
    assertEquals([order.company_ico, documents[0].client_registration_no, order.invoice_error], ["27082440", "27082440", null]);
  }
});

Deno.test("nothing is changed when the edit cannot be recorded", async () => {
  resetPersonInvoice();
  fails = { log: true };
  assertEquals((await editBilling()).status, "not_updated");
  assertEquals([order.is_company, order.invoice_error, events], [false, null, []]);
});

Deno.test("a corrected invoice stays corrected when its e-mail fails", async () => {
  resetPersonInvoice();
  fails = { mail: "Opravená faktura" };
  assertEquals(await editBilling(), { status: "invoice_updated", email_sent: false });
  assertEquals([order.company_ico, order.invoice_error], ["27082440", null]);
  assertEquals(logged("send_invoice"), ["failed"]);
  assertEquals(mails.map((m) => m.to), ["alert@example.com"]);
  assertStringIncludes(mails[0].html, "Znovu poslat email"); // tlačítko v adminu
});

Deno.test("a billing edit keeps the error of a storno that is still missing", async () => {
  resetPersonInvoice({ status: "refunded", invoice_error: "Fakturoid 500: storno" });
  assertEquals((await editBilling()).status, "invoice_updated");
  assertEquals(order.invoice_error, "Fakturoid 500: storno");
});

Deno.test("without an invoice only the order is saved", async () => {
  reset({ ...NOT_INVOICED, invoice_error: "Invalid IČO: 1" });
  documents = [];
  assertEquals(await editBilling(), { status: "billing_saved" });
  assertEquals(billingOf(order), ACME);
  assertEquals(order.invoice_error, "Invalid IČO: 1"); // faktura pořád chybí
  assertEquals([documents, contacts.length, mails, logs], [[], 1, [], []]);
});

Deno.test("a failed save without an invoice changes nothing and leaves no lock", async () => {
  reset({ ...NOT_INVOICED, invoice_error: "Invalid IČO: 1" });
  documents = [];
  fails = { saveDocument: true };
  assertEquals((await editBilling()).status, "not_updated");
  assertEquals([order.is_company, order.invoice_error], [false, "Invalid IČO: 1"]);
});

Deno.test("an invoice left by an unfinished attempt gets the current customer", async () => {
  resetPersonInvoice({ ...NOT_INVOICED, ...ACME }); // údaje se změnily, až když faktura ve Fakturoidu vznikla
  const before = { ...documents[0] };
  assertEquals((await call("retry")).status, "created");
  assertEquals(documents, [{ ...before, subject_id: 8, ...COMPANY }]);
  assertEquals(order.fakturoid_invoice_id, "42");
  assertEquals(events, ["update", "wait 2000", "pdf"]);
});

Deno.test("sending the invoice again clears only the error it solves", async () => {
  reset({ status: "completed", invoice_error: "mail refused" });
  assertEquals((await call("resend_email")).status, "resent");
  assertEquals(order.invoice_error, null);

  for (const [status, invoice_error] of [["completed", LOCK_NOTE], ["completed", UNFINISHED], ["refunded", "Fakturoid 500: storno"]]) {
    reset({ status, invoice_error });
    assertEquals((await call("resend_email")).status, "resent");
    assertEquals(order.invoice_error, invoice_error);
  }
});

Deno.test("the old action that issued a new invoice is gone", async () => {
  resetPersonInvoice();
  const req = new Request("http://localhost/create-invoice", {
    method: "POST",
    body: JSON.stringify({ order_id: ORDER, action: "cancel_and_reissue" }),
  });
  assertEquals((await handleCreateInvoice(req, ctx)).status, 400);
});
