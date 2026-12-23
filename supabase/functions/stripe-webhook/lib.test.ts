// ================================================
// Tests for stripe-webhook pure helpers
// ================================================
// Run: deno test supabase/functions/stripe-webhook/lib.test.ts
// ================================================

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  decideEmailTypes,
  buildOrderConfirmationItems,
  parseAdminRecipients,
  buildAdminNotificationItems,
  buildAdminOrderUrl,
  reviewInvitationScheduledAt,
  reviewTokenExpiresAt,
  readPaidLines,
} from "./lib.ts";

const guide = (id: string) => ({ id, slug: "pruvodce" });
const itinerary = (id: string) => ({ id, slug: "itinerar-na-miru" });

Deno.test("decideEmailTypes: all standard products → OrderConfirmation only", () => {
  const decision = decideEmailTypes([guide("p1"), guide("p2")]);
  assertEquals(decision.hasStandardProducts, true);
  assertEquals(decision.hasCustomItinerary, false);
  assertEquals([...decision.standardProductIds].sort(), ["p1", "p2"]);
});

Deno.test("decideEmailTypes: all custom itinerary → CustomItineraryReceived only", () => {
  const decision = decideEmailTypes([itinerary("p-custom")]);
  assertEquals(decision.hasStandardProducts, false);
  assertEquals(decision.hasCustomItinerary, true);
  assertEquals(decision.standardProductIds.size, 0);
});

Deno.test("decideEmailTypes: mixed cart (standard + custom) → both emails", () => {
  const decision = decideEmailTypes([guide("p-standard"), itinerary("p-custom")]);
  assertEquals(decision.hasStandardProducts, true);
  assertEquals(decision.hasCustomItinerary, true);
  assertEquals([...decision.standardProductIds], ["p-standard"]);
});

Deno.test("decideEmailTypes: empty product list → no emails", () => {
  const decision = decideEmailTypes([]);
  assertEquals(decision.hasStandardProducts, false);
  assertEquals(decision.hasCustomItinerary, false);
});

Deno.test("buildOrderConfirmationItems: filters out custom-itinerary line items", () => {
  const products = [
    { id: "p-standard", title: "Toskánsko – průvodce" },
    { id: "p-custom", title: "Individuální itinerář" },
  ];
  const orderItems = [
    { product_id: "p-standard", quantity: 1, price_at_purchase: 199 },
    { product_id: "p-custom", quantity: 1, price_at_purchase: 2990 },
  ];
  const items = buildOrderConfirmationItems(
    products,
    orderItems,
    new Set(["p-standard"])
  );
  assertEquals(items.length, 1);
  assertEquals(items[0], {
    productTitle: "Toskánsko – průvodce",
    quantity: 1,
    priceAtPurchase: 199,
  });
});

Deno.test("buildOrderConfirmationItems: preserves quantity", () => {
  const products = [{ id: "p1", title: "Produkt 1" }];
  const orderItems = [
    { product_id: "p1", quantity: 3, price_at_purchase: 199 },
  ];
  const items = buildOrderConfirmationItems(
    products,
    orderItems,
    new Set(["p1"])
  );
  assertEquals(items[0].quantity, 3);
  assertEquals(items[0].priceAtPurchase, 199);
});

Deno.test("buildOrderConfirmationItems: fallback title when product missing", () => {
  const products: Array<{ id: string; title: string }> = [];
  const orderItems = [
    { product_id: "orphan-id", quantity: 1, price_at_purchase: 100 },
  ];
  const items = buildOrderConfirmationItems(
    products,
    orderItems,
    new Set(["orphan-id"])
  );
  assertEquals(items[0].productTitle, "Neznámý produkt");
});

Deno.test("parseAdminRecipients: undefined env → výchozí adresa Jany", () => {
  assertEquals(parseAdminRecipients(undefined), ["cestybezmapy@gmail.com"]);
});

Deno.test("parseAdminRecipients: prázdný string → výchozí adresa Jany", () => {
  assertEquals(parseAdminRecipients(""), ["cestybezmapy@gmail.com"]);
});

Deno.test("parseAdminRecipients: jedna adresa", () => {
  assertEquals(parseAdminRecipients("foo@example.com"), ["foo@example.com"]);
});

Deno.test("parseAdminRecipients: více adres s mezerami a prázdnými segmenty", () => {
  assertEquals(
    parseAdminRecipients("a@x.cz, b@y.cz ,,c@z.cz"),
    ["a@x.cz", "b@y.cz", "c@z.cz"]
  );
});

Deno.test("buildAdminNotificationItems: obsahuje i custom-itinerary položky", () => {
  const products = [
    { id: "p-standard", title: "Toskánsko – průvodce" },
    { id: "p-custom", title: "Individuální itinerář" },
  ];
  const orderItems = [
    { product_id: "p-standard", quantity: 2, price_at_purchase: 199 },
    { product_id: "p-custom", quantity: 1, price_at_purchase: 2499 },
  ];
  const items = buildAdminNotificationItems(products, orderItems);
  assertEquals(items, [
    { productTitle: "Toskánsko – průvodce", quantity: 2, priceAtPurchase: 199 },
    { productTitle: "Individuální itinerář", quantity: 1, priceAtPurchase: 2499 },
  ]);
});

Deno.test("buildAdminNotificationItems: fallback titulek pro neznámý produkt", () => {
  const items = buildAdminNotificationItems(
    [],
    [{ product_id: "p-missing", quantity: 1, price_at_purchase: 100 }]
  );
  assertEquals(items[0].productTitle, "Neznámý produkt");
});

Deno.test("buildAdminOrderUrl: undefined base URL → undefined (e-mail bez tlačítka)", () => {
  assertEquals(buildAdminOrderUrl(undefined, "ord-1"), undefined);
});

Deno.test("buildAdminOrderUrl: prázdný string → undefined", () => {
  assertEquals(buildAdminOrderUrl("", "ord-1"), undefined);
});

Deno.test("buildAdminOrderUrl: složí React Admin deep-link", () => {
  assertEquals(
    buildAdminOrderUrl("https://admin.example.com", "ord-1"),
    "https://admin.example.com/#/orders/ord-1"
  );
});

Deno.test("buildAdminOrderUrl: ořeže trailing slash", () => {
  assertEquals(
    buildAdminOrderUrl("https://admin.example.com/", "ord-1"),
    "https://admin.example.com/#/orders/ord-1"
  );
});

Deno.test("buildAdminOrderUrl: ořeže okolní whitespace z base URL", () => {
  assertEquals(
    buildAdminOrderUrl("  https://admin.example.com/  ", "ord-1"),
    "https://admin.example.com/#/orders/ord-1"
  );
});

Deno.test("buildAdminOrderUrl: string jen z mezer → undefined", () => {
  assertEquals(buildAdminOrderUrl("   ", "ord-1"), undefined);
});

import { computeOrderTotal, haleruToCzk } from "./lib.ts";

Deno.test("haleruToCzk: 149000 haléřů → 1490 Kč", () => {
  assertEquals(haleruToCzk(149000), 1490);
});

Deno.test("haleruToCzk: 0 → 0", () => {
  assertEquals(haleruToCzk(0), 0);
});

Deno.test("computeOrderTotal: použije Stripe amount_total (haléře → celé Kč)", () => {
  assertEquals(computeOrderTotal({ amount_total: 149000 }, []), 1490);
});

Deno.test("computeOrderTotal: amount_total null → fallback součet cen produktů", () => {
  assertEquals(
    computeOrderTotal({ amount_total: null }, [{ price: 1490 }, { price: 590 }]),
    2080,
  );
});

Deno.test("computeOrderTotal: amount_total 0 → fallback (0 je falsy, zachováno z originálu)", () => {
  assertEquals(computeOrderTotal({ amount_total: 0 }, [{ price: 1490 }]), 1490);
});

Deno.test("reviewInvitationScheduledAt = now + 21 days ISO", () => {
  const now = new Date("2026-07-11T10:00:00.000Z");
  const result = reviewInvitationScheduledAt(now);
  if (result !== "2026-08-01T10:00:00.000Z") throw new Error(`got ${result}`);
});

Deno.test("reviewTokenExpiresAt = now + 365 days ISO", () => {
  const now = new Date("2026-07-11T10:00:00.000Z");
  const result = reviewTokenExpiresAt(now);
  if (result !== "2027-07-11T10:00:00.000Z") throw new Error(`got ${result}`);
});

Deno.test("readPaidLines: no line or a line without a price → null", () => {
  assertEquals(readPaidLines([]), null);
  assertEquals(readPaidLines([{ quantity: 1, amount_total: 10000, price: null }]), null);
});

Deno.test("readPaidLines: a missing quantity counts as one piece", () => {
  const line = { quantity: null, amount_total: 16000, price: { metadata: { supabase_product_id: "p1" } } };
  assertEquals(readPaidLines([line]), [{ product_id: "p1", quantity: 1, price_at_purchase: 160 }]);
});
