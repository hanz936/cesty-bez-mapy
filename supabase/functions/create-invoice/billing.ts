import { isValidIco } from "./ares.ts";
import type { BillingFields } from "./types.ts";

const TEXT_FIELDS = [
  "company_name", "company_ico", "company_dic", "billing_street", "billing_city", "billing_zip",
] as const;
const MAX_LENGTH = 200;

/** Vrátí očištěné údaje pro zápis do orders, nebo text chyby pro admina. */
export function parseBilling(input: unknown): BillingFields | string {
  const raw = (input ?? {}) as Record<string, unknown>;
  if (typeof raw.is_company !== "boolean" || TEXT_FIELDS.some((f) => raw[f] != null && typeof raw[f] !== "string")) {
    return "Fakturační údaje mají neplatný tvar.";
  }
  const billing = { is_company: raw.is_company } as BillingFields;
  for (const field of TEXT_FIELDS) {
    billing[field] = raw.is_company ? ((raw[field] ?? "") as string).trim() || null : null;
  }
  if (!billing.is_company) return billing;

  if (TEXT_FIELDS.some((f) => f !== "company_dic" && !billing[f])) return "Vyplňte název firmy, IČO, ulici, město a PSČ.";
  if (!isValidIco(billing.company_ico!)) return "Neplatné IČO.";
  if (TEXT_FIELDS.some((f) => (billing[f]?.length ?? 0) > MAX_LENGTH)) return `Údaj smí mít nejvýš ${MAX_LENGTH} znaků.`;
  return billing;
}
