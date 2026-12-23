// ================================================
// Pure helpers for stripe-webhook checkout email decisions
// ================================================
// Extracted from index.ts so the branching logic (mixed cart → which
// emails to send) is unit-testable without spinning up the whole Edge
// Function runtime.
// ================================================

export interface ProductRow {
  id: string;
  title: string;
}

export interface OrderItemForEmail {
  productTitle: string;
  quantity: number;
  priceAtPurchase: number;
}

export interface OrderItemForRpc {
  product_id: string;
  quantity: number;
  price_at_purchase: number;
}

export interface EmailDecision {
  hasStandardProducts: boolean;
  hasCustomItinerary: boolean;
  standardProductIds: Set<string>;
}

const ITINERARY_SLUG = "itinerar-na-miru";

// Decide which emails to send based on product mix:
// - standard products (file downloads) → OrderConfirmation
// - custom itinerary product (planning needed) → CustomItineraryReceived
// - mixed cart → both
// Rozhoduje zaplacený produkt, ne to, jestli se k němu propojila žádost.
export function decideEmailTypes(
  products: Array<{ id: string; slug: string }>
): EmailDecision {
  const standardProductIds = new Set(
    products.filter((p) => p.slug !== ITINERARY_SLUG).map((p) => p.id)
  );
  return {
    hasStandardProducts: standardProductIds.size > 0,
    hasCustomItinerary: products.some((p) => p.slug === ITINERARY_SLUG),
    standardProductIds,
  };
}

// Build OrderConfirmation items array from the loaded products + RPC items,
// filtered to standard (non-custom-itinerary) products only.
export function buildOrderConfirmationItems(
  products: ProductRow[],
  orderItems: OrderItemForRpc[],
  standardProductIds: Set<string>
): OrderItemForEmail[] {
  const titleById = new Map(products.map((p) => [p.id, p.title]));
  return orderItems
    .filter((item) => standardProductIds.has(item.product_id))
    .map((item) => ({
      productTitle: titleById.get(item.product_id) ?? "Neznámý produkt",
      quantity: item.quantity,
      priceAtPurchase: item.price_at_purchase,
    }));
}

// Výchozí příjemce admin notifikací — Jana (vlastní byznys i operativu).
// Stejný vzor jako FAKTUROID_ALERT_EMAIL v create-invoice.
export const DEFAULT_ADMIN_NOTIFICATION_EMAIL = "cestybezmapy@gmail.com";

// Parsuje ADMIN_NOTIFICATION_EMAIL env: více adres oddělených čárkou.
// Prázdná / nenastavená hodnota → výchozí adresa.
export function parseAdminRecipients(envValue: string | undefined): string[] {
  const parsed = (envValue ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : [DEFAULT_ADMIN_NOTIFICATION_EMAIL];
}

// Položky pro admin notifikaci — na rozdíl od buildOrderConfirmationItems
// nefiltruje custom itineráře: admin vidí kompletní obsah objednávky.
export function buildAdminNotificationItems(
  products: ProductRow[],
  orderItems: OrderItemForRpc[]
): OrderItemForEmail[] {
  const titleById = new Map(products.map((p) => [p.id, p.title]));
  return orderItems.map((item) => ({
    productTitle: titleById.get(item.product_id) ?? "Neznámý produkt",
    quantity: item.quantity,
    priceAtPurchase: item.price_at_purchase,
  }));
}

// Deep-link na detail objednávky v React Admin panelu.
// Bez nastavené base URL vrací undefined — šablona pak skryje tlačítko.
export function buildAdminOrderUrl(
  adminPanelUrl: string | undefined,
  orderId: string
): string | undefined {
  const base = adminPanelUrl?.trim();
  if (!base) return undefined;
  return `${base.replace(/\/+$/, "")}/#/orders/${orderId}`;
}

// Stripe posílá částky v haléřích (minor units). Převede na celé Kč.
export function haleruToCzk(amountInHaleru: number): number {
  return amountInHaleru / 100;
}

// Celková částka objednávky v Kč.
// Preferuje Stripe `amount_total` (haléře → Kč); když chybí (null/0),
// fallback = součet jednotkových cen produktů. Logika 1:1 přenesená
// z index.ts, aby šla unit-testovat (haléř-bug regresní síť).
export function computeOrderTotal(
  session: { amount_total: number | null },
  products: { price: number }[],
): number {
  if (session.amount_total) {
    return haleruToCzk(session.amount_total);
  }
  return products.reduce((sum, p) => sum + p.price, 0);
}

export const REVIEW_INVITATION_DELAY_DAYS = 21;
export const REVIEW_TOKEN_TTL_DAYS = 365;

const DAY_MS = 24 * 60 * 60 * 1000;

/** ISO timestamp for the Resend scheduled_at of the review invitation (+21 days; Resend max is 30). */
export function reviewInvitationScheduledAt(now: Date): string {
  return new Date(now.getTime() + REVIEW_INVITATION_DELAY_DAYS * DAY_MS).toISOString();
}

/** ISO timestamp for review_requests.expires_at (+12 months — guides are bought well before the trip). */
export function reviewTokenExpiresAt(now: Date): string {
  return new Date(now.getTime() + REVIEW_TOKEN_TTL_DAYS * DAY_MS).toISOString();
}

/** Paid Stripe lines as order items; null when there is no line or one carries no product ID. */
export function readPaidLines(
  lines: { quantity: number | null; amount_total: number; price: { metadata: Record<string, string> } | null }[],
): OrderItemForRpc[] | null {
  const items = lines.map((line) => {
    const quantity = line.quantity ?? 1;
    return {
      product_id: line.price?.metadata.supabase_product_id ?? "",
      quantity,
      price_at_purchase: haleruToCzk(line.amount_total) / quantity,
    };
  });
  return items.length > 0 && items.every((item) => item.product_id) ? items : null;
}
