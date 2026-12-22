import type Stripe from "https://esm.sh/stripe@22.2.0?target=denonext";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import type { Database } from "../_shared/database.types.ts";
import { jsonResponse } from "../_shared/http.ts";
import { logInfo, logWarn } from "../_shared/log.ts";

export interface SyncRequest {
  product_id?: string;
  /** Re-sync button: a new Stripe product and price, e.g. after the test -> live key switch. */
  force_recreate?: boolean;
}

interface ProductImages {
  image_url: string | null;
  gallery_images: unknown;
}

/** Card image first, then the gallery: https only, no duplicates, at most 8 (Stripe's limit). */
export function buildStripeImageUrls({ image_url, gallery_images }: ProductImages): string[] {
  const gallery: Array<{ src?: unknown } | null> = Array.isArray(gallery_images) ? gallery_images : [];
  const urls = [image_url, ...gallery.map((item) => item?.src)];
  return [...new Set(urls)]
    .filter((url): url is string => typeof url === "string" && url.startsWith("https://"))
    .slice(0, 8);
}

/**
 * Makes the Stripe product and price match the database row and stores their IDs.
 * Safe to repeat: a new price is created only when the stored one does not fit.
 */
export async function syncProduct(
  db: SupabaseClient<Database>,
  stripe: Pick<Stripe, "products" | "prices">,
  request: SyncRequest,
  retried = false,
): Promise<Response> {
  const { product_id, force_recreate } = request;
  if (!product_id) return jsonResponse({ error: "Missing required field: product_id" }, 400, {});

  const { data: row, error: readError } = await db
    .from("products")
    .select("id, title, description, price, image_url, gallery_images, stripe_product_id, stripe_price_id")
    .eq("id", product_id)
    .maybeSingle();
  if (readError) throw new Error(`Product read failed: ${readError.message}`);
  if (!row) return jsonResponse({ error: "Produkt nenalezen" }, 404, {});
  if (row.price <= 0 || row.price > 100000) {
    return jsonResponse({ error: "Neplatná cena - musí být číslo mezi 0 a 100 000 Kč" }, 400, {});
  }

  const images = buildStripeImageUrls(row);
  const metadata = { supabase_product_id: row.id };
  const unit_amount = Math.round(row.price * 100);

  let stripeProductId = force_recreate ? null : row.stripe_product_id;
  if (stripeProductId) {
    await stripe.products.update(stripeProductId, {
      name: row.title,
      description: row.description,
      // stripe-node leaves an empty array out of the request; only "" clears the field.
      images: images.length > 0 ? images : "",
      // An archived product is not available for purchase.
      active: true,
    });
  } else {
    const product = await stripe.products.create({
      name: row.title,
      description: row.description || undefined,
      images,
      metadata,
    });
    stripeProductId = product.id;
    logInfo("stripe_product_created", { product_id: row.id, stripe_product_id: stripeProductId });
  }

  let stripePriceId = force_recreate ? null : row.stripe_price_id;
  if (stripePriceId) {
    try {
      const price = await stripe.prices.retrieve(stripePriceId);
      const fits = price.active && price.currency === "czk" && price.product === stripeProductId &&
        price.unit_amount === unit_amount;
      if (!fits) stripePriceId = null;
    } catch (error) {
      if ((error as { code?: string }).code !== "resource_missing") throw error;
      stripePriceId = null;
    }
  }
  if (!stripePriceId) {
    const price = await stripe.prices.create({ product: stripeProductId, unit_amount, currency: "czk", metadata });
    stripePriceId = price.id;
    logInfo("stripe_price_created", { product_id: row.id, stripe_price_id: stripePriceId, unit_amount });
  }

  const ids = { stripe_product_id: stripeProductId, stripe_price_id: stripePriceId };
  // Only while the row still has the price and product this sync read: an overlapping
  // save or re-sync may have stored newer IDs and archived our product.
  const { data: written, error: writeError } = await db
    .from("products")
    .update({ ...ids, stripe_sync_error: null })
    .eq("id", row.id)
    .eq("price", row.price)
    .filter("stripe_product_id", row.stripe_product_id ? "eq" : "is", row.stripe_product_id)
    .select("title, description, image_url, gallery_images");
  if (writeError) throw new Error(`Stripe IDs write failed: ${writeError.message}`);

  if (written.length === 0) {
    if (retried) throw new Error("Product changed again during the sync");
    return syncProduct(db, stripe, request, true);
  }

  // Last, so that a failure above never leaves the shop pointing at an archived product.
  if (force_recreate && row.stripe_product_id) {
    try {
      await stripe.products.update(row.stripe_product_id, { active: false });
      logInfo("stripe_product_archived", { stripe_product_id: row.stripe_product_id });
    } catch (error) {
      // After the test -> live key switch the old ID belongs to the other mode.
      logWarn("stripe_product_archive_failed", {
        stripe_product_id: row.stripe_product_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Saved again meanwhile: our older details may have reached Stripe last.
  const [saved] = written;
  const changed = saved.title !== row.title || saved.description !== row.description ||
    String(buildStripeImageUrls(saved)) !== String(images);
  if (changed && !retried) return syncProduct(db, stripe, { product_id }, true);

  return jsonResponse({ success: true, ...ids }, 200, {});
}
