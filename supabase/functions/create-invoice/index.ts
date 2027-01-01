// ================================================
// Supabase Edge Function: create-invoice
// ================================================
// Issues a Fakturoid invoice for a paid order, downloads the PDF, and sends
// it to the customer via Resend (through the shared sendEmail wrapper).
// Every document is issued once: the order is locked first and the document is
// looked up in Fakturoid by custom_id before it is created.
//
// Actions:
//   create              — first-time invoice for a paid order
//   retry               — admin manual retry after failure (same as create)
//   resend_email        — admin manual email resend (PDF re-attached)
//   storno_invoice      — issue storno faktura (full refund only, neplátce DPH)
//   update_billing      — admin edits the customer; an issued invoice is corrected
//                         under the same number and sent again
//
// Dual-caller: invoked by stripe-webhook (via ctx.supabaseAdmin.functions.invoke(),
// sb_secret_ apikey → serveEdge 'secret' auth branch, no role check) and by the
// admin UI via supabase.functions.invoke() (user JWT → 'user' branch, assertAdmin
// role check). CORS is handled entirely by the serveEdge/withCors wrapper.
// ================================================

import Stripe from "https://esm.sh/stripe@22.2.0?target=denonext";
import { type QueryData, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { FakturoidClient, RejectedError, type TokenPersister } from "./fakturoid.ts";
import {
  mapClientToBilling, mapOrderToClient, mapOrderToInvoice, mapOrderToStornoInvoice, mapOrderToSubject, todayIso,
} from "./mapping.ts";
import { parseBilling } from "./billing.ts";
import { isValidIco } from "./ares.ts";
import { clientFail } from "./clientFail.ts";
import type {
  CreateInvoiceRequest, FakturoidInvoiceResponse, OrderRow, OrderItemRow,
} from "./types.ts";
import { sendEmail, makeResendClient } from "../_shared/email/sendEmail.ts";
import { serveEdge } from "../_shared/serveEdge.ts";
import { assertAdmin } from "../_shared/assertAdmin.ts";
import { logError } from "../_shared/log.ts";
import type { Database, Json } from "../_shared/database.types.ts";

const resend = makeResendClient();
const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY") as string, {
  apiVersion: "2026-05-27.dahlia",
});

// Populated from ctx.supabaseAdmin at the top of the serveEdge handler on each
// invocation (no module-level client construction — see serveEdge migration).
// Referenced by closures below (persister, logIntegration, etc.) that are only
// ever invoked during request handling, i.e. after this assignment has run.
let supabase: SupabaseClient<Database>;

const CFG = {
  clientId: Deno.env.get("FAKTUROID_CLIENT_ID")!,
  clientSecret: Deno.env.get("FAKTUROID_CLIENT_SECRET")!,
  slug: Deno.env.get("FAKTUROID_SLUG")!,
  userAgent: Deno.env.get("FAKTUROID_USER_AGENT")!,
};

const ALERTS_ENABLED = Deno.env.get("FAKTUROID_ALERTS_ENABLED") === "true";
const ALERT_TO = Deno.env.get("FAKTUROID_ALERT_EMAIL") || "parma29@seznam.cz";

const persister: TokenPersister = {
  async load() {
    const { data } = await supabase.from("fakturoid_tokens").select("*").maybeSingle();
    if (!data) return null;
    return { token: data.access_token, expiresAt: new Date(data.expires_at) };
  },
  async save(t) {
    await supabase.from("fakturoid_tokens")
      .upsert({
        id: true,
        access_token: t.token,
        expires_at: t.expiresAt.toISOString(),
        updated_at: new Date().toISOString(),
      });
  },
};

const fakturoid = new FakturoidClient(CFG, fetch, { persister });

async function logIntegration(orderId: string, action: string, success: boolean, error?: string) {
  const { error: insertError } = await supabase.from("integration_logs").insert({
    service: "fakturoid",
    action,
    status: success ? "success" : "failed",
    error_message: error ?? null,
    metadata: { order_id: orderId },
  });
  if (insertError) {
    logError("integration_logs_insert_failed", { order_id: orderId, action, message: insertError.message });
  }
}

async function sendAlertEmail(orderId: string, action: string, errorMessage: string): Promise<void> {
  if (!ALERTS_ENABLED) return;
  try {
    await sendEmail(resend, {
      type: "invoice-alert",
      to: ALERT_TO,
      idempotencyKey: `invoice-alert/${orderId}/${action}/${Date.now()}`,
      templateProps: { orderId, action, errorMessage },
    }, { supabase });
  } catch (e) {
    logError("invoice_alert_email_failed", {
      order_id: orderId,
      action,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

const orderItemsQuery = (orderId: string) =>
  supabase
    .from("order_items")
    .select("product_id, quantity, price_at_purchase, vat_rate_at_purchase, products!inner(title)")
    .eq("order_id", orderId);
type OrderItemsQueryRow = QueryData<ReturnType<typeof orderItemsQuery>>[number];

async function loadOrderWithItems(orderId: string): Promise<{ order: OrderRow; items: OrderItemRow[] }> {
  const { data: order, error: oErr } = await supabase
    .from("orders").select("*").eq("id", orderId).single();
  if (oErr || !order) throw new Error(`Order ${orderId} not found`);
  const { data: items, error: iErr } = await orderItemsQuery(orderId);
  if (iErr || !items) throw new Error(`Items for ${orderId} not found`);
  // DB numeric columns (price_at_purchase, vat_rate_at_purchase, total_amount)
  // serialize as strings at runtime (Postgres numeric → JSON string, avoids
  // precision loss); the generated Database type labels them `number` but the
  // app-level OrderRow/OrderItemRow contract (consumed by mapping.ts/Fakturoid's
  // string decimal API) has always been `string` — same pattern as
  // stripe-webhook's `Number(order.total_amount)`, just the inverse direction.
  // String() here is a typing bridge only; runtime values are unchanged.
  const mapped: OrderItemRow[] = (items as OrderItemsQueryRow[]).map((i) => ({
    product_id: i.product_id,
    product_title: i.products.title,
    quantity: i.quantity,
    price_at_purchase: String(i.price_at_purchase),
    vat_rate_at_purchase: String(i.vat_rate_at_purchase),
  }));
  return { order: toOrderRow(order), items: mapped };
}

function toOrderRow(row: Database["public"]["Tables"]["orders"]["Row"]): OrderRow {
  return { ...row, total_amount: String(row.total_amount) } as unknown as OrderRow;
}

// Text vidí admin u objednávky i v Přehledu. Když běh spadne, zámek zůstane a upozorní na nedokončený doklad.
const LOCK_NOTE = "Doklad se právě zpracovává. Pokud to trvá déle než 10 minut, spusťte akci znovu.";
const UNFINISHED_NOTE = "Úprava faktury možná nedoběhla. Uložte fakturační údaje znovu.";
const LOCK_TTL_MS = 10 * 60_000; // déle než nejdelší běh funkce (400 s na tarifu Pro)

/** Zamkne objednávku pro vystavení jednoho dokladu a vrátí její čerstvý stav, nebo null, když doklad právě
 *  vystavuje jiný běh. Rozhoduje jediný podmíněný UPDATE, takže ze dvou souběžných volání projde jedno.
 *  Zámek uvolní až zápis výsledku do invoice_error. */
async function lockOrder(
  order: OrderRow,
  emptyColumn: "fakturoid_invoice_id" | "fakturoid_storno_id",
  unchanged = false, // jen když se objednávka od načtení vůbec nezměnila
): Promise<OrderRow | null> {
  const locked = order.invoice_error === LOCK_NOTE;
  if (locked && Date.now() - Date.parse(order.updated_at) < LOCK_TTL_MS) return null;
  const update = supabase.from("orders").update({ invoice_error: LOCK_NOTE })
    .eq("id", order.id).is(emptyColumn, null);
  const { data, error } = await (locked || unchanged
    ? update.eq("updated_at", order.updated_at) // i převzetí prošlého zámku
    : update.isDistinct("invoice_error", LOCK_NOTE)).select("*");
  if (error) throw new Error(`Objednávku se nepodařilo zamknout: ${error.message}`);
  return data.length > 0 ? toOrderRow(data[0]) : null;
}

/** Text v invoice_error před zamčením, k vrácení, když se nic nezměnilo. Zámek po spadlém běhu znamená, že
 *  faktura a objednávka možná nesouhlasí. */
const previousError = (order: OrderRow) => order.invoice_error === LOCK_NOTE ? UNFINISHED_NOTE : order.invoice_error;

const busy = () => jsonOk({ status: "busy", error: "Doklad se právě zpracovává, zkuste to za chvíli." });

/** supabase-js chybu vrací, nevyhazuje. Neuložená změna nesmí projít jako úspěch. */
async function saveOrder(orderId: string, values: Partial<OrderRow>): Promise<void> {
  const { error } = await supabase.from("orders")
    .update({ invoice_error: null, ...values } as Database["public"]["Tables"]["orders"]["Update"])
    .eq("id", orderId);
  if (error) throw new Error(`Zápis do objednávky selhal: ${error.message}`);
}

/** Zaznamená platbu z Stripe (u storna vrácení peněz), aby byl doklad ve Fakturoidu zaplacený.
 *  Selhání doklad neruší, jen se ohlásí. */
async function recordPaymentOn(orderId: string, invoice: FakturoidInvoiceResponse): Promise<void> {
  if (invoice.status === "paid") return; // doklad převzatý z dřívějšího pokusu
  try {
    await fakturoid.recordPayment(invoice.id, todayIso());
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await logIntegration(orderId, "record_payment", false, msg);
    logError("record_payment_failed", { order_id: orderId, invoice_id: invoice.id, message: msg });
    await sendAlertEmail(orderId, "record_payment", `Platbu se nepodařilo zaznamenat na dokladu ${invoice.number}: ${msg}`);
  }
}

async function isFullyRefunded(paymentIntentId: string): Promise<boolean> {
  const { latest_charge } = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] });
  return (latest_charge as Stripe.Charge | null)?.refunded === true;
}

function bytesToBase64(bytes: Uint8Array): string {
  // Chunk to avoid call-stack overflow on large PDFs
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunkSize)));
  }
  return btoa(binary);
}

async function sendInvoiceEmailFor(
  order: OrderRow,
  invoiceId: number,
  invoiceNumber: string,
  idempotencyKey: string,
  corrected = false,
) {
  const pdf = await fakturoid.downloadPdf(invoiceId);
  const pdfBase64 = bytesToBase64(pdf);
  await sendEmail(resend, {
    type: corrected ? "invoice-corrected" : "invoice",
    to: order.customer_email,
    idempotencyKey,
    templateProps: {
      customerName: order.customer_name,
      orderId: order.id,
      invoiceNumber,
    },
    attachments: [{ filename: `faktura-${invoiceNumber}${corrected ? "-opravena" : ""}.pdf`, content: pdfBase64 }],
  }, { supabase });
  await supabase.from("orders").update({
    invoice_sent: true,
    invoice_sent_at: new Date().toISOString(),
  }).eq("id", order.id);
  await logIntegration(order.id, "send_invoice", true);
}

async function sendStornoInvoiceEmailFor(
  order: OrderRow,
  stornoId: number,
  stornoNumber: string,
  originalInvoiceNumber: string,
) {
  const pdf = await fakturoid.downloadPdf(stornoId);
  const pdfBase64 = bytesToBase64(pdf);
  await sendEmail(resend, {
    type: "storno-invoice",
    to: order.customer_email,
    idempotencyKey: `storno/${order.id}`,
    templateProps: {
      customerName: order.customer_name,
      orderId: order.id,
      stornoNumber,
      originalInvoiceNumber,
    },
    attachments: [{ filename: `storno-${stornoNumber}.pdf`, content: pdfBase64 }],
  }, { supabase });
  await logIntegration(order.id, "send_storno", true);
}

/** Hotový doklad platí, i když e-mail zákazníkovi neodejde. Selhání se jen ohlásí. */
async function sendOrReport(orderId: string, action: string, alert: string, send: () => Promise<void>): Promise<boolean> {
  try {
    await send();
    return true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await logIntegration(orderId, action, false, msg);
    await sendAlertEmail(orderId, action, `${alert} (${msg})`);
    logError(`${action}_failed`, { order_id: orderId, message: msg });
    return false;
  }
}

async function actionCreate(orderId: string): Promise<Response> {
  const { order: loaded, items } = await loadOrderWithItems(orderId);
  if (loaded.fakturoid_invoice_id) {
    return jsonOk({ status: "already_invoiced", invoice_id: loaded.fakturoid_invoice_id });
  }
  const order = await lockOrder(loaded, "fakturoid_invoice_id");
  if (!order) return busy();
  if (order.is_company && order.company_ico && !isValidIco(order.company_ico)) {
    const err = `Invalid IČO: ${order.company_ico}`;
    await supabase.from("orders").update({ invoice_error: err }).eq("id", orderId);
    await logIntegration(orderId, "create_invoice", false, err);
    await sendAlertEmail(orderId, "create_invoice", err);
    return jsonOk({ status: "validation_error", error: err });
  }
  try {
    const subjectPayload = mapOrderToSubject(order);
    const subject = await fakturoid.findOrCreateSubject(subjectPayload);
    const payload = mapOrderToInvoice(order, items, subject.id);
    const invoice = await fakturoid.findOrCreateInvoice(payload);
    await recordPaymentOn(orderId, invoice);
    await saveOrder(orderId, {
      fakturoid_invoice_id: String(invoice.id),
      fakturoid_invoice_number: invoice.number,
      fakturoid_invoice_url: invoice.public_html_url,
    });
    await logIntegration(orderId, "create_invoice", true);
    await sendInvoiceEmailFor(order, invoice.id, invoice.number, `invoice/${order.id}`);
    return jsonOk({ status: "created", invoice_id: invoice.id, invoice_number: invoice.number });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await supabase.from("orders").update({ invoice_error: msg }).eq("id", orderId);
    await logIntegration(orderId, "create_invoice", false, msg);
    await sendAlertEmail(orderId, "create_invoice", msg);
    logError("create_invoice_failed", { order_id: orderId, message: msg });
    return jsonOk(clientFail("error"));
  }
}

async function actionResendEmail(orderId: string): Promise<Response> {
  const { order } = await loadOrderWithItems(orderId);
  if (!order.fakturoid_invoice_id || !order.fakturoid_invoice_number) {
    return jsonOk({ status: "no_invoice" });
  }
  const attempt = Date.now();
  try {
    await sendInvoiceEmailFor(
      order,
      Number(order.fakturoid_invoice_id),
      order.fakturoid_invoice_number,
      `invoice-retry/${order.id}/${attempt}`,
    );
    // Chyba po neodeslaném e-mailu je tím vyřešená. Zámek, nedokončená úprava a chybějící storno ne.
    await supabase.from("orders").update({ invoice_error: null }).eq("id", orderId).neq("status", "refunded")
      .isDistinct("invoice_error", LOCK_NOTE).isDistinct("invoice_error", UNFINISHED_NOTE);
    return jsonOk({ status: "resent" });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await logIntegration(orderId, "resend_invoice", false, msg);
    await sendAlertEmail(orderId, "resend_invoice", msg);
    logError("resend_invoice_failed", { order_id: orderId, message: msg });
    return jsonOk(clientFail("error"));
  }
}

const STORNO_ATTEMPTS = 12; // po 5 s, dohromady necelá minuta

async function actionStornoInvoice(orderId: string, attempt = 1): Promise<Response> {
  const { order: loaded, items } = await loadOrderWithItems(orderId);
  if (!loaded.fakturoid_invoice_id || !loaded.fakturoid_invoice_number) {
    return jsonOk({ status: "no_invoice" });
  }
  if (loaded.fakturoid_storno_id) {
    return jsonOk({ status: "already_stornoed", storno_id: loaded.fakturoid_storno_id });
  }
  const order = await lockOrder(loaded, "fakturoid_storno_id");
  if (!order) {
    // Peníze se můžou vrátit právě během úpravy údajů a webhook už se podruhé neozve.
    if (attempt < STORNO_ATTEMPTS) {
      await new Promise((r) => setTimeout(r, 5000));
      return actionStornoInvoice(orderId, attempt + 1);
    }
    const msg = "Storno se nevystavilo, objednávku blokovala jiná akce. Vystavte ho v adminu na záložce Fakturace.";
    await logIntegration(orderId, "create_storno", false, msg);
    await sendAlertEmail(orderId, "create_storno", msg);
    return busy();
  }
  let storno: FakturoidInvoiceResponse;
  try {
    // Stav „refunded“ má objednávka i po částečném vrácení nebo ruční změně v adminu.
    if (!(await isFullyRefunded(order.stripe_payment_id))) {
      await supabase.from("orders").update({ invoice_error: previousError(loaded) }).eq("id", orderId);
      return jsonOk({ status: "not_refunded", error: "Podle Stripe není vrácená celá platba, storno se nevystavilo." });
    }
    const original = await fakturoid.getInvoice(order.fakturoid_invoice_id!);
    storno = await fakturoid.findOrCreateInvoice(mapOrderToStornoInvoice(order, items, original));
    await recordPaymentOn(orderId, storno);
    await saveOrder(orderId, {
      // Po stornu už údaje opravit nejde, po nedokončené úpravě proto platí odběratel z faktury.
      ...(previousError(loaded) === UNFINISHED_NOTE && mapClientToBilling(original)),
      fakturoid_storno_id: String(storno.id),
      fakturoid_storno_number: storno.number,
    });
    await logIntegration(orderId, "create_storno", true);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await supabase.from("orders").update({ invoice_error: msg }).eq("id", orderId);
    await logIntegration(orderId, "create_storno", false, msg);
    await sendAlertEmail(orderId, "create_storno", msg);
    logError("create_storno_failed", { order_id: orderId, message: msg });
    return jsonOk(clientFail("error"));
  }
  await sendOrReport(
    orderId,
    "send_storno",
    `Storno faktura ${storno.number} je vystavená, ale e-mail zákazníkovi neodešel. Pošlete ji z Fakturoidu.`,
    () => sendStornoInvoiceEmailFor(order, storno.id, storno.number, order.fakturoid_invoice_number!),
  );
  return jsonOk({ status: "stornoed", storno_id: storno.id });
}

/** Opraví odběratele na stejné faktuře (stejné číslo a částka) a potom v objednávce. Faktura je první,
 *  protože ji Fakturoid může odmítnout. Bez vystavené faktury uloží jen objednávku. */
async function actionUpdateBilling(body: CreateInvoiceRequest, admin: CreateInvoiceCtx["userClaims"]): Promise<Response> {
  const billing = parseBilling(body.billing);
  if (typeof billing === "string") return jsonOk({ status: "invalid", error: billing });
  const { order: loaded } = await loadOrderWithItems(body.order_id);
  if (loaded.fakturoid_storno_id) {
    return jsonOk({ status: "has_storno", error: "Faktura už má storno, fakturační údaje nejde změnit." });
  }
  if (loaded.updated_at !== body.updated_at) {
    return jsonOk({ status: "changed", error: "Objednávka se mezitím změnila. Zavřete okno, zkontrolujte údaje a úpravu zopakujte." });
  }
  const invoiceId = loaded.fakturoid_invoice_id;
  const order = await lockOrder(loaded, invoiceId ? "fakturoid_storno_id" : "fakturoid_invoice_id", true);
  if (!order) return busy();
  const previous = previousError(loaded);
  const unsolved = previous === UNFINISHED_NOTE ? null : previous; // co po povedené úpravě zůstane
  const corrected = { ...order, ...billing };
  let logId: string | null = null;
  const finishLog = async (values: Database["public"]["Tables"]["integration_logs"]["Update"]) => {
    const { error } = await supabase.from("integration_logs").update(values).eq("id", logId!);
    if (error) logError("integration_logs_update_failed", { order_id: order.id, message: error.message });
  };
  try {
    if (!invoiceId) {
      await saveOrder(order.id, { ...billing, invoice_error: unsolved });
      return jsonOk({ status: "billing_saved" });
    }
    const before = await fakturoid.getInvoice(invoiceId);
    const subject = await fakturoid.findOrCreateSubject(mapOrderToSubject(corrected));
    // Kdo, kdy a co měnil, se zapisuje ještě před změnou: bez záznamu se odeslaná faktura nesmí změnit.
    const metadata = { order_id: order.id, changed_by: admin ? { id: admin.id, email: admin.email } : null, before };
    const { data: log, error } = await supabase.from("integration_logs")
      .insert({ service: "fakturoid", action: "update_invoice", status: "pending", metadata: metadata as unknown as Json })
      .select("id").single();
    if (error) throw new Error(`Záznam o opravě se neuložil: ${error.message}`);
    logId = log.id;

    const after = await fakturoid.updateInvoice(invoiceId, { subject_id: subject.id, ...mapOrderToClient(corrected) });
    // U vrácené objednávky může text hlásit chybějící storno, to oprava nevyřešila.
    await saveOrder(order.id, { ...billing, invoice_error: order.status === "refunded" ? unsolved : null });
    await finishLog({ status: "success", metadata: { ...metadata, after } as unknown as Json });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const unchanged = !logId || e instanceof RejectedError;
    const { data: unlocked } = await supabase.from("orders")
      .update({ invoice_error: unchanged ? previous : UNFINISHED_NOTE }).eq("id", order.id).select("updated_at");
    // S novou verzí objednávky může admin uložit znovu ze stejného okna.
    const failed = (status: string, error: string) => jsonOk({ status, error, updated_at: unlocked?.[0]?.updated_at });
    if (logId) await finishLog({ status: "failed", error_message: msg });
    else await logIntegration(order.id, "update_invoice", false, msg);
    logError("update_invoice_failed", { order_id: order.id, message: msg });
    if (msg.includes("document_locked")) {
      return failed(
        "not_updated",
        "Faktura je ve Fakturoidu zamčená, nic se nezměnilo. Odemkněte ji tam a uložte údaje znovu.",
      );
    }
    await sendAlertEmail(order.id, "update_invoice", unchanged ? msg : `${UNFINISHED_NOTE} (${msg})`);
    if (!unchanged) return failed("error", UNFINISHED_NOTE);
    if (!(e instanceof RejectedError)) return failed("not_updated", "Úprava se nepovedla, nic se nezměnilo. Zkuste to znovu.");
    return failed(
      "not_updated",
      msg.startsWith("Fakturoid 422")
        ? "Fakturoid údaje odmítl, nic se nezměnilo. Zkontrolujte IČO, DIČ a adresu."
        : "Fakturoid změnu nepovolil, nic se nezměnilo. Zkontrolujte tam, že faktura existuje, limit kontaktů a stav účtu.",
    );
  }

  const number = order.fakturoid_invoice_number!;
  const emailSent = await sendOrReport(
    order.id,
    "send_invoice",
    `Faktura ${number} je opravená, ale e-mail zákazníkovi neodešel. Pošlete ji v adminu tlačítkem „Znovu poslat email“.`,
    () => sendInvoiceEmailFor(order, Number(invoiceId), number, `invoice-corrected/${order.id}/${Date.now()}`, true),
  );
  return jsonOk({ status: "invoice_updated", email_sent: emailSent });
}

function jsonOk(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** Kontext od serveEdge zúžený na to, co handler používá (serveEdge typuje ctx jako any). */
export interface CreateInvoiceCtx {
  authMode: string;
  userClaims?: { id: string; email?: string } | null;
  supabaseAdmin: SupabaseClient<Database>;
}

export async function handleCreateInvoice(req: Request, ctx: CreateInvoiceCtx): Promise<Response> {
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

  // user větev (admin z UI) → ověřit roli; secret větev (stripe-webhook) → propustit
  if (ctx.authMode === "user") {
    const gate = await assertAdmin(ctx, {});
    if (!gate.ok) return gate.response;
  }
  // authMode === "secret" → service caller (webhook), žádný role check

  supabase = ctx.supabaseAdmin;

  let body: CreateInvoiceRequest;
  try { body = await req.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
  if (!body.order_id || !body.action) {
    return new Response("Missing order_id or action", { status: 400 });
  }

  switch (body.action) {
    case "create":
    case "retry":
      return await actionCreate(body.order_id);
    case "resend_email":
      return await actionResendEmail(body.order_id);
    case "storno_invoice":
      return await actionStornoInvoice(body.order_id);
    case "update_billing":
      return await actionUpdateBilling(body, ctx.userClaims);
    default:
      return new Response(`Unknown action: ${body.action}`, { status: 400 });
  }
}

serveEdge({ auth: ["user", "secret"], fnName: "create-invoice" }, handleCreateInvoice);
