// ================================================
// Supabase Edge Function: Create Stripe Checkout Session
// ================================================
// Vytvoří Stripe Checkout Session pro platbu
// - Přijme pole produktů (product IDs)
// - Načte stripe_price_id z databáze
// - Vytvoří Stripe Checkout Session
// - Podporuje anonymous users
// ================================================

import Stripe from "https://esm.sh/stripe@22.2.0?target=denonext";
import { type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { serveEdge } from "../_shared/serveEdge.ts";
import { clientIp, enforceRateLimit } from "../_shared/rateLimit.ts";
import { jsonResponse, readJsonObject } from "../_shared/http.ts";
import { logInfo, logError } from "../_shared/log.ts";
import type { Database } from "../_shared/database.types.ts";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY") as string, {
  apiVersion: "2026-05-27.dahlia",
});

const allowedUrlPrefixes = [
  "https://cestybezmapy.cz",
  "https://www.cestybezmapy.cz",
  "https://cesty-bez-mapy-git-development-jana-novakovas-projects.vercel.app",
  "http://localhost:5173",
  "http://localhost:5174",
];

function isAllowedUrl(url: unknown): url is string {
  return typeof url === "string" && allowedUrlPrefixes.some(
    (prefix) => url.startsWith(prefix + "/") || url === prefix
  );
}

interface LineItem {
  product_id: string;
  quantity?: number;
  custom_itinerary_request_id?: string | null;
}

interface BillingFields {
  is_company?: boolean;
  company_ico?: string;
  company_dic?: string;
  company_name?: string;
  billing_street?: string;
  billing_city?: string;
  billing_zip?: string;
}

interface CreateCheckoutRequest {
  line_items: LineItem[];
  customer_email?: string;
  customer_name?: string;
  success_url: string;
  cancel_url: string;
  billing?: BillingFields;
  marketing_consent?: boolean;
  privacy_policy_version?: string;
}

// Jen malá písmena, jak ID vrací databáze: webhook podle něj pozná propojenou žádost.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ITINERARY_SLUG = "itinerar-na-miru";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Pokladna přijme jen vlastní, dosud nezaplacenou žádost u itineráře na míru.
async function checkItineraryRequest(
  supabase: SupabaseClient<Database>,
  requestId: string,
  slug: string | null | undefined,
  userId: string | null,
): Promise<{ message: string; status: number } | null> {
  const invalid = { message: "Žádost o itinerář se nepodařilo ověřit. Vyplň prosím dotazník znovu.", status: 400 };
  if (!userId || slug !== ITINERARY_SLUG || typeof requestId !== "string" || !UUID_RE.test(requestId)) return invalid;
  const { data: request, error } = await supabase
    .from("custom_itinerary_requests")
    .select("status, order_items(id)")
    .eq("id", requestId)
    .eq("auth_user_id", userId)
    .maybeSingle();
  if (error) {
    logError("checkout_request_load_failed", { message: error.message });
    return { message: "Nepodařilo se ověřit žádost o itinerář. Zkus to prosím znovu.", status: 500 };
  }
  if (!request) return invalid;
  if (request.order_items.length > 0 || !["new", "in_progress"].includes(request.status)) {
    return { message: "Tahle žádost o itinerář už je zaplacená nebo uzavřená. Odeber ji prosím z košíku.", status: 400 };
  }
  return null;
}

/** Kontext od serveEdge zúžený na to, co handler používá (serveEdge typuje ctx jako any). */
export interface CreateCheckoutSessionCtx {
  supabaseAdmin: SupabaseClient<Database>;
  authMode: string;
  userClaims: { id: string } | null;
}

export async function handleCreateCheckoutSession(req: Request, ctx: CreateCheckoutSessionCtx): Promise<Response> {
  try {
    // Parse request body
    const body = await readJsonObject<CreateCheckoutRequest>(req);
    const {
      line_items,
      customer_email,
      customer_name,
      success_url,
      cancel_url,
      billing,
      marketing_consent,
      privacy_policy_version,
    } = body;

    // SEC-02/SEC-03: per-IP rate limit (abuse / Stripe cost protection).
    const allowed = await enforceRateLimit(ctx.supabaseAdmin, {
      bucket: `checkout:${clientIp(req)}`,
      limit: 10,
      windowSeconds: 60,
    });
    if (!allowed) {
      return jsonResponse({ error: "Příliš mnoho požadavků, zkus to prosím za chvíli." }, 429, {});
    }

    // user_id přihlášeného uživatele (ne z body - zabraňuje spoofingu). Auth
    // mode 'user' znamená, že volající poslal platný JWT (viz serveEdge auth:
    // ["user", "publishable"]); anonymní košík matchne 'publishable'.
    const userId: string | null =
      ctx.authMode === "user" ? ctx.userClaims?.id ?? null : null;

    // Validace
    const isItem = (item: LineItem | null) => typeof item?.product_id === "string" && UUID_RE.test(item.product_id);
    if (!Array.isArray(line_items) || line_items.length === 0 || !line_items.every(isItem)) {
      return jsonResponse({ error: "Chybí položky k objednání (line_items)" }, 400, {});
    }

    if (!success_url || !cancel_url) {
      return jsonResponse({ error: "Chybí success_url nebo cancel_url" }, 400, {});
    }

    if (!isAllowedUrl(success_url) || !isAllowedUrl(cancel_url)) {
      return jsonResponse({ error: "Nepovolená URL adresa" }, 400, {});
    }

    // Validace fakturačních údajů pro B2B (firma = chce fakturu)
    const b: BillingFields = billing ?? {};
    if (b.is_company) {
      if (
        !b.company_ico ||
        !b.company_name ||
        !b.billing_street ||
        !b.billing_city ||
        !b.billing_zip
      ) {
        return jsonResponse({ error: "Vyplň prosím všechny fakturační údaje." }, 400, {});
      }
    }

    logInfo("checkout_session_requested", {
      line_items_count: line_items.length,
      user_id: userId ?? "anonymous",
    });

    const supabase: SupabaseClient<Database> = ctx.supabaseAdmin;

    // Načtení stripe_price_id pro všechny produkty z databáze
    const productIds = line_items.map((item) => item.product_id);
    if (new Set(productIds).size !== productIds.length) {
      return jsonResponse({ error: "Každý produkt může být v košíku jen jednou." }, 400, {});
    }

    const { data: products, error: productsError } = await supabase
      .from("products")
      .select("id, title, slug, stripe_price_id")
      .in("id", productIds)
      .eq("is_active", true)
      .eq("is_deleted", false);

    if (productsError) {
      logError("checkout_products_load_failed", { message: productsError.message });
      return jsonResponse({ error: "Nepodařilo se načíst produkty z databáze" }, 500, {});
    }

    // Nedostupnou položku pokladna odmítne, aby zákazník neplatil jen za zbytek košíku.
    const unavailable = productIds.filter((id) => !products.some((product) => product.id === id));
    if (unavailable.length > 0) {
      return jsonResponse({
        error: "Některé položky košíku už nejsou v prodeji. Odeber je prosím a zkus to znovu.",
        unavailable_product_ids: unavailable,
      }, 400, {});
    }

    // Kontrola, že všechny produkty mají stripe_price_id
    // (chyba obchodu, ne zákazníka: 500 skončí v Sentry a web ukáže obecný text)
    const missingStripeProducts = products.filter((p) => !p.stripe_price_id);
    if (missingStripeProducts.length > 0) {
      logError("checkout_products_missing_stripe_price", {
        titles: missingStripeProducts.map((p) => p.title),
      });
      return jsonResponse({
        error: `Některé produkty nemají nastavenou cenu ve Stripe: ${missingStripeProducts.map((p) => p.title).join(", ")}`,
      }, 500, {});
    }

    // Validace množství položek - musí být celé číslo 1-10 (pokud je zadáno)
    for (const item of line_items) {
      const q = item.quantity;
      if (q !== undefined && !(Number.isInteger(q) && q >= 1 && q <= 10)) {
        return jsonResponse({ error: "Neplatné množství položky (povoleno 1–10)" }, 400, {});
      }
    }

    // Mapování line_items na Stripe formát
    const stripeLineItems: Stripe.Checkout.SessionCreateParams.LineItem[] =
      products.map((product) => {
        const requestItem = line_items.find(
          (item) => item.product_id === product.id
        );
        return {
          // Sem se dostanou jen produkty, které prošly missingStripeProducts
          // kontrolou výše (stripe_price_id je truthy) — null→undefined je jen
          // typový přemostění pro Stripe.LineItem (runtime beze změny).
          price: product.stripe_price_id ?? undefined,
          quantity: requestItem?.quantity || 1,
        };
      });

    logInfo("checkout_stripe_line_items", {
      line_items: stripeLineItems.map((item) => `${item.price} x${item.quantity}`),
    });

    // Příprava metadata pro session
    const metadata: Record<string, string> = {};

    // Přidání user_id pokud existuje (anonymous nebo registered)
    if (userId) {
      metadata.supabase_user_id = userId;
    }

    // Přidání customer info pokud existuje
    if (customer_name) {
      metadata.customer_name = customer_name;
    }

    // Fakturační údaje (B2B / Fakturoid)
    metadata.is_company = String(!!b.is_company);
    if (b.is_company) {
      metadata.company_ico = b.company_ico!;
      metadata.company_dic = b.company_dic ?? "";
      metadata.company_name = b.company_name!;
      metadata.billing_street = b.billing_street!;
      metadata.billing_city = b.billing_city!;
      metadata.billing_zip = b.billing_zip!;
    }

    // Mapování product_id -> custom_itinerary_request_id pro položky košíku,
    // které vznikly z formuláře "itinerář na míru". Webhook podle toho propojí
    // order_items s původním záznamem v custom_itinerary_requests.
    const customRequestsMapping: Record<string, string> = {};
    for (const item of line_items) {
      const requestId = item.custom_itinerary_request_id ?? "";
      const product = products.find((p) => p.id === item.product_id);
      // Itinerář nejde dodat bez žádosti, takže bez ní projde jen jiný produkt.
      if (!requestId && product?.slug !== ITINERARY_SLUG) continue;
      const refusal = await checkItineraryRequest(supabase, requestId, product?.slug, userId);
      if (refusal) return jsonResponse({ error: refusal.message }, refusal.status, {});
      customRequestsMapping[item.product_id] = requestId;
    }

    if (Object.keys(customRequestsMapping).length > 0) {
      metadata.custom_requests = JSON.stringify(customRequestsMapping);
    }

    // Marketingový souhlas (Ecomail). IP/UA zachytáváme TADY (okamžik souhlasu),
    // webhook je z metadat zapíše do newsletter_consent_log.
    if (marketing_consent) {
      const consentIp = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
      const consentUa = (req.headers.get("user-agent") ?? "").slice(0, 500);
      metadata.marketing_consent = "true";
      metadata.consent_ip = consentIp;
      metadata.consent_ua = consentUa;
      metadata.privacy_policy_version = privacy_policy_version ?? "unknown";
    }

    // Co Stripe nepřijme (metadata do 500 znaků, vadný e-mail), by skončilo jako naše 500. Číslo vezme, PSČ z ARES jím je.
    const fits = (value: unknown) => ["string", "number"].includes(typeof value) && String(value).length <= 500;
    const email: unknown = customer_email ?? "";
    if (!Object.values(metadata).every(fits) || (email !== "" && !(fits(email) && EMAIL_RE.test(String(email))))) {
      return jsonResponse({ error: "Některý z údajů je neplatný nebo příliš dlouhý." }, 400, {});
    }

    // Vytvoření Stripe Checkout Session
    const sessionParams: Stripe.Checkout.SessionCreateParams = {
      mode: "payment",
      payment_method_types: ["card"],
      line_items: stripeLineItems,
      success_url: success_url,
      cancel_url: cancel_url,
      metadata: metadata,
      locale: "cs", // Čeština
      // Sbírat email pokud není předvyplněn
      customer_email: customer_email || undefined,
      // Pokud nemáme email, necháme Stripe sbírat billing details
      billing_address_collection: customer_email ? "auto" : "required",
      // Umožnit úpravu množství
      // Poznámka: Pro digitální produkty většinou nechceme měnit množství
    };

    // Pokud nemáme email, sbíráme ho v Stripe formuláři
    if (!customer_email) {
      sessionParams.customer_creation = "always";
    }

    const session = await stripe.checkout.sessions.create(sessionParams);

    logInfo("checkout_session_created", { session_id: session.id });

    // Vrácení URL pro redirect
    return jsonResponse({
      success: true,
      session_id: session.id,
      url: session.url,
    }, 200, {});
  } catch (error) {
    logError("checkout_session_creation_failed", {
      error: error instanceof Error ? error.message : String(error),
    });

    return jsonResponse({ error: "Nepodařilo se vytvořit platební session" }, 500, {});
  }
}

serveEdge({ auth: ["user", "publishable"], fnName: "create-checkout-session" }, handleCreateCheckoutSession);
