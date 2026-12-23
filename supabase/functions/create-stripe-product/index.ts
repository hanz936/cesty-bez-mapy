// ================================================
// Supabase Edge Function: Create Stripe Product
// ================================================
// Description: Makes the Stripe product and price match a product row.
//              Called by the admin panel after a product is saved and by
//              its "Re-sync do Stripe" button (force_recreate).
// ================================================

import Stripe from "https://esm.sh/stripe@22.2.0?target=denonext";
import { jsonResponse, readJsonObject } from "../_shared/http.ts";
import { serveEdge } from "../_shared/serveEdge.ts";
import { assertAdmin } from "../_shared/assertAdmin.ts";
import { logError } from "../_shared/log.ts";
import { type SyncRequest, syncProduct } from "./lib.ts";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY") as string, {
  apiVersion: "2026-05-27.dahlia",
});

serveEdge({ auth: "user", fnName: "create-stripe-product" }, async (req, ctx) => {
  try {
    // Auth check - only admins can create/update Stripe products.
    // SEC-06: tightened from aal1 (user_roles.role==='admin') to is_admin()/aal2 via assertAdmin.
    const gate = await assertAdmin(ctx, {});
    if (!gate.ok) return gate.response;

    return await syncProduct(ctx.supabaseAdmin, stripe, await readJsonObject<SyncRequest>(req));
  } catch (error) {
    logError("create_stripe_product_failed", {
      error: error instanceof Error ? error.message : String(error),
    });

    return jsonResponse(
      { error: "Nepodařilo se vytvořit produkt ve Stripe" },
      500,
      {},
    );
  }
});
