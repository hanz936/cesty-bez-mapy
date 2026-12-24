// types.ts
// Fakturoid v3 API types — subset we use.
// Reference: https://www.fakturoid.cz/api/v3

export interface FakturoidSubjectPayload {
  name: string;
  email?: string;
  registration_no?: string;  // IČO
  vat_no?: string;           // DIČ
  street?: string;
  city?: string;
  zip?: string;
  country: string;           // "CZ"
  custom_id: string;         // stable identifier for dedup lookup (e-mail, company: e-mail:IČO)
}

export interface FakturoidSubjectResponse {
  id: number;
  custom_id: string | null;
  name: string;
  // other fields exist but we only need these
}

export interface FakturoidLine {
  name: string;
  quantity: number;
  unit_price: string;        // string per API contract (decimal)
  vat_rate: number;
}

/** Customer details stored on the document itself, independent of the contact. */
export interface FakturoidClientFields {
  client_name: string | null;
  client_street: string | null;
  client_city: string | null;
  client_zip: string | null;
  client_country: string | null;
  client_registration_no: string | null;  // IČO
  client_vat_no: string | null;           // DIČ
}

export interface FakturoidInvoicePayload extends FakturoidClientFields {
  subject_id: number;
  lines: FakturoidLine[];
  currency: string;
  language: string;
  payment_method: string;
  issued_on: string;           // YYYY-MM-DD
  taxable_fulfillment_due?: string;
  due_on: string;
  due?: number;                // days; 0 = due on issue date (Stripe-paid)
  note?: string;
  custom_id: string;           // our only protection against issuing a document twice
  hide_bank_account?: boolean;
  eet?: boolean;
}

export interface FakturoidInvoiceResponse extends FakturoidClientFields {
  id: number;
  custom_id: string | null;
  number: string;
  status: string;              // open, sent, overdue, paid, cancelled, uncollectible
  subject_id: number;
  public_html_url: string;
}

export interface FakturoidToken {
  access_token: string;
  expires_in: number;
  token_type: string;
}

export interface FakturoidError {
  errors?: Record<string, string[]>;
  message?: string;
}

export type FakturoidAction = 'create' | 'retry' | 'resend_email' | 'storno_invoice' | 'update_billing';

export interface CreateInvoiceRequest {
  order_id: string;
  action: FakturoidAction;
  billing?: unknown;           // update_billing: ověří parseBilling
  updated_at?: string;         // update_billing: verze objednávky, ze které admin vycházel
}

export interface BillingFields {
  is_company: boolean;
  company_name: string | null;
  company_ico: string | null;
  company_dic: string | null;
  billing_street: string | null;
  billing_city: string | null;
  billing_zip: string | null;
}

export interface OrderRow extends BillingFields {
  id: string;
  customer_email: string;
  customer_name: string;
  total_amount: string;
  stripe_payment_id: string;
  status: string;
  fakturoid_invoice_id: string | null;
  fakturoid_invoice_number: string | null;
  fakturoid_invoice_url: string | null;
  fakturoid_storno_id: string | null;
  fakturoid_storno_number: string | null;
  invoice_sent: boolean;
  invoice_sent_at: string | null;
  invoice_error: string | null;
  updated_at: string;
}

export interface OrderItemRow {
  product_id: string;
  product_title: string;
  quantity: number;
  price_at_purchase: string;
  vat_rate_at_purchase: string;
}
