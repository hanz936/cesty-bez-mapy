// ================================================
// Supabase Edge Function: Get Download URL (unified)
// ================================================
// Validates download token, generates 1-hour signed URLs for assets in
// either products-pdfs (standard) or custom-itinerary-pdfs (custom)
// based on asset_type discriminator. Tokens created since audit 3.5.4 (F5)
// expire after 7 days (expires_at); tokens created before that are NULL
// (perpetual, kept for backward compatibility).
// Audit columns (download_count, last_downloaded_at) updated on each call.
// ================================================

import { type QueryData, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import type { Database } from "../_shared/database.types.ts";
import { serveEdge } from "../_shared/serveEdge.ts";
import { jsonResponse, readJsonObject } from "../_shared/http.ts";
import { logInfo, logError, queryError } from "../_shared/log.ts";
import { reportProblem } from "../_shared/sentry.ts";

interface GetDownloadRequest {
  token: string;
}

interface DownloadItem {
  product_id: string | null;
  product_title: string;
  download_url: string;
}

interface GetDownloadResponse {
  success: true;
  asset_type: 'product_pdf' | 'custom_itinerary_pdf';
  downloads: DownloadItem[];
  /** Some PDFs of the order could not be prepared now. */
  incomplete: boolean;
  expires_in: number;
}

const FN_NAME = "get-download-url";
const SIGNED_URL_TTL_SECONDS = 3600;
/** All our tokens fit; the database would refuse some other texts with an error, which is no outage. */
const TOKEN_RE = /^[A-Za-z0-9]{1,128}$/;

/** The part of the serveEdge context the handler uses (serveEdge types ctx as any). */
export interface GetDownloadUrlCtx {
  supabaseAdmin: SupabaseClient<Database>;
}

export async function handleGetDownloadUrl(req: Request, ctx: GetDownloadUrlCtx): Promise<Response> {
  try {
    const { token } = await readJsonObject<GetDownloadRequest>(req);

    if (!token || typeof token !== "string") {
      return jsonResponse({ error: "Chybí download token" }, 400, {});
    }

    if (!TOKEN_RE.test(token)) {
      return jsonResponse({ error: "Neplatný download token" }, 404, {});
    }

    logInfo("verifying_download_token", { tokenPrefix: token.substring(0, 8) });

    const supabase: SupabaseClient<Database> = ctx.supabaseAdmin;

    const { data: tokenRow, error: tokenError } = await supabase
      .from("download_tokens")
      .select("id, token, asset_type, order_id, custom_itinerary_request_id, expires_at")
      .eq("token", token)
      .maybeSingle();

    if (tokenError) throw queryError("download_tokens", tokenError);
    if (!tokenRow) {
      logInfo("download_token_not_found");
      return jsonResponse({ error: "Neplatný download token" }, 404, {});
    }

    if (tokenRow.expires_at && new Date(tokenRow.expires_at) < new Date()) {
      return jsonResponse({ error: "Platnost odkazu ke stažení vypršela" }, 410, {});
    }

    // DB CHECK constraint download_tokens_one_target_check guarantees the ID that belongs to the
    // asset_type, so the last branch is unreachable in practice.
    let response: GetDownloadResponse;
    if (tokenRow.asset_type === 'product_pdf' && tokenRow.order_id) {
      response = await buildProductDownloads(supabase, tokenRow.order_id);
    } else if (tokenRow.asset_type === 'custom_itinerary_pdf' && tokenRow.custom_itinerary_request_id) {
      response = await buildCustomItineraryDownload(supabase, tokenRow.custom_itinerary_request_id);
    } else {
      throw new Error(`unknown asset_type ${tokenRow.asset_type}`);
    }

    if (response.downloads.length === 0) {
      // A token is created only for something with a PDF, so the PDF was taken away later.
      await reportProblem("download_without_pdf", {
        fn: FN_NAME,
        target_id: tokenRow.order_id ?? tokenRow.custom_itinerary_request_id ?? "",
      });
      return jsonResponse({ error: "Žádné PDF soubory nejsou dostupné ke stažení" }, 404, {});
    }

    await supabase
      .from("download_tokens")
      .update({ last_downloaded_at: new Date().toISOString() })
      .eq("id", tokenRow.id);

    await supabase.rpc('increment_download_count', { token_id: tokenRow.id });

    return jsonResponse(response, 200, {});

  } catch (error) {
    logError("get_download_url_error", { message: error instanceof Error ? error.message : String(error) });
    return jsonResponse({ error: "PDF se teď nepodařilo připravit. Zkus to prosím za chvíli znovu." }, 500, {});
  }
}

serveEdge({ auth: "publishable", fnName: FN_NAME }, handleGetDownloadUrl);

const productDownloadsQuery = (supabase: SupabaseClient<Database>, orderId: string) =>
  supabase
    .from("order_items")
    .select(`
      product_id,
      products (
        id,
        title,
        pdf_url
      )
    `)
    .eq("order_id", orderId);

type ProductDownloadsRow = QueryData<ReturnType<typeof productDownloadsQuery>>[number];

async function buildProductDownloads(
  supabase: SupabaseClient<Database>,
  orderId: string,
): Promise<GetDownloadResponse> {
  const { data: orderItems, error } = await productDownloadsQuery(supabase, orderId);

  if (error) throw queryError("order_items", error);

  const downloads: DownloadItem[] = [];
  const unsigned: string[] = [];
  for (const item of orderItems as ProductDownloadsRow[]) {
    const product = item.products;
    if (!product?.pdf_url) continue;

    const { data: signed, error: signError } = await supabase.storage
      .from("products-pdfs")
      .createSignedUrl(product.pdf_url, SIGNED_URL_TTL_SECONDS);

    if (signError || !signed) {
      logError("failed_to_sign_url", { productId: product.id, message: signError?.message });
      unsigned.push(product.id);
      continue;
    }

    downloads.push({
      product_id: product.id,
      product_title: product.title,
      download_url: signed.signedUrl,
    });
  }

  // Together, so that an unreachable Sentry does not cost the customer a timeout for each PDF.
  await Promise.all(unsigned.map((id) => reportProblem("pdf_not_signed", { fn: FN_NAME, product_id: id })));
  if (unsigned.length > 0 && downloads.length === 0) throw new Error("no PDF of the order could be signed");
  return { success: true, asset_type: 'product_pdf', downloads, incomplete: unsigned.length > 0, expires_in: SIGNED_URL_TTL_SECONDS };
}

async function buildCustomItineraryDownload(
  supabase: SupabaseClient<Database>,
  requestId: string,
): Promise<GetDownloadResponse> {
  const { data: request, error } = await supabase
    .from("custom_itinerary_requests")
    .select("id, final_pdf_url, form_data")
    .eq("id", requestId)
    .maybeSingle();

  if (error) throw queryError("custom_itinerary_requests", error);
  if (!request?.final_pdf_url) {
    return { success: true, asset_type: 'custom_itinerary_pdf', downloads: [], incomplete: false, expires_in: SIGNED_URL_TTL_SECONDS };
  }

  const { data: signed, error: signError } = await supabase.storage
    .from("custom-itinerary-pdfs")
    .createSignedUrl(request.final_pdf_url, SIGNED_URL_TTL_SECONDS);

  if (signError || !signed) {
    logError("failed_to_sign_url", { requestId, message: signError?.message });
    await reportProblem("pdf_not_signed", { fn: FN_NAME, request_id: requestId });
    throw signError ?? new Error("no signed URL");
  }

  const formData = request.form_data as { specific_destination?: string } | null;
  const destination = formData?.specific_destination || "Tvůj individuální itinerář";

  return {
    success: true,
    asset_type: 'custom_itinerary_pdf',
    downloads: [{
      product_id: null,
      product_title: destination,
      download_url: signed.signedUrl,
    }],
    incomplete: false,
    expires_in: SIGNED_URL_TTL_SECONDS,
  };
}
