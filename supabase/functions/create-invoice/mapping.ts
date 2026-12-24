// mapping.ts
import type {
  BillingFields, FakturoidClientFields, FakturoidInvoicePayload, FakturoidInvoiceResponse, FakturoidSubjectPayload,
  OrderRow, OrderItemRow,
} from "./types.ts";

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Kontakt se hledá podle custom_id a už se nepřepisuje, proto má firma na stejném e-mailu vlastní. */
export function mapOrderToSubject(order: OrderRow): FakturoidSubjectPayload {
  const email = order.customer_email.trim().toLowerCase();
  if (order.is_company) {
    return {
      name: order.company_name!,
      email: order.customer_email,
      registration_no: order.company_ico!,
      vat_no: order.company_dic ?? undefined,
      street: order.billing_street!,
      city: order.billing_city!,
      zip: order.billing_zip!,
      country: "CZ",
      custom_id: `${email}:${order.company_ico}`,
    };
  }
  return {
    name: order.customer_name,
    email: order.customer_email,
    country: "CZ",
    custom_id: email,
  };
}

/** Odběratel přímo na faktuře. Vždy všechna pole, i prázdná, aby se nedoplnila z kontaktu,
 *  který může nést starší údaje. */
export function mapOrderToClient(order: OrderRow): FakturoidClientFields {
  if (order.is_company) {
    return {
      client_name: order.company_name!,
      client_street: order.billing_street!,
      client_city: order.billing_city!,
      client_zip: order.billing_zip!,
      client_country: "CZ",
      client_registration_no: order.company_ico!,
      client_vat_no: order.company_dic ?? "",
    };
  }
  return {
    client_name: order.customer_name,
    client_street: "",
    client_city: "",
    client_zip: "",
    client_country: "CZ",
    client_registration_no: "",
    client_vat_no: "",
  };
}

/** Opak mapOrderToClient. Prázdný text místo null, protože firma musí mít v orders vyplněnou adresu. */
export function mapClientToBilling(client: FakturoidClientFields): BillingFields {
  const is_company = !!client.client_registration_no;
  const text = (value: string | null) => is_company ? value ?? "" : null;
  return {
    is_company,
    company_name: text(client.client_name),
    company_ico: text(client.client_registration_no),
    company_dic: text(client.client_vat_no) || null,
    billing_street: text(client.client_street),
    billing_city: text(client.client_city),
    billing_zip: text(client.client_zip),
  };
}

export function mapOrderToInvoice(
  order: OrderRow,
  items: OrderItemRow[],
  subjectId: number,
): FakturoidInvoicePayload {
  const today = todayIso();

  const lines = items.map((item) => ({
    name: item.product_title,
    quantity: item.quantity,
    unit_price: item.price_at_purchase,
    vat_rate: 0,
  }));

  return {
    subject_id: subjectId,
    ...mapOrderToClient(order),
    lines,
    currency: "CZK",
    language: "cz",
    payment_method: "card",
    issued_on: today,
    due_on: today,
    due: 0,
    note: `Stripe payment: ${order.stripe_payment_id}`,
    custom_id: order.id,
    hide_bank_account: true,
    eet: false, // online platba se do EET neeviduje, nespoléhat na výchozí nastavení účtu
  };
}

/** Storno neplátce DPH: samostatný doklad se zápornou cenou (záporné množství Fakturoid odmítá)
 *  a s odběratelem z původní faktury. */
export function mapOrderToStornoInvoice(
  order: OrderRow,
  items: OrderItemRow[],
  original: FakturoidInvoiceResponse,
): FakturoidInvoicePayload {
  const today = todayIso();
  const lines = items.map((item) => ({
    name: item.product_title,
    quantity: item.quantity,
    unit_price: String(-Number(item.price_at_purchase)),
    vat_rate: 0,
  }));
  return {
    subject_id: original.subject_id,
    client_name: original.client_name,
    client_street: original.client_street ?? "",
    client_city: original.client_city ?? "",
    client_zip: original.client_zip ?? "",
    client_country: original.client_country,
    client_registration_no: original.client_registration_no ?? "",
    client_vat_no: original.client_vat_no ?? "",
    lines,
    currency: "CZK",
    language: "cz",
    payment_method: "card",
    issued_on: today,
    due_on: today,
    due: 0,
    note: `Storno faktury ${original.number} z důvodu vrácení peněz. Stripe refund: ${order.stripe_payment_id}`,
    custom_id: `${order.id}-storno`,
    hide_bank_account: true,
    eet: false,
  };
}
