// @ts-nocheck — React email šablona; typy řeší esbuild při deploy, není cíl CORR-02 (viz plán F-1 Task 5)
import { Text } from "react-email";
import * as React from "react";
import { BrandLayout } from "./BrandLayout.tsx";
import { colors, sizes } from "./styles.ts";
import { vocativeFirstName } from "../vocative.ts";
import type { InvoiceProps } from "../types.ts";

const textStyle: React.CSSProperties = {
  fontSize: sizes.bodyText,
  lineHeight: 1.6,
  color: colors.text,
  margin: `0 0 ${sizes.bodyText}`,
};

const noteStyle: React.CSSProperties = {
  ...textStyle,
  color: colors.textMuted,
  fontSize: sizes.smallText,
  margin: 0,
};

export function InvoiceCorrected(props: InvoiceProps): React.ReactElement {
  const greeting = vocativeFirstName(props.customerName);
  return (
    <BrandLayout
      preview={`Opravená faktura ${props.invoiceNumber}`}
      heroHeading={`Opravená faktura ${props.invoiceNumber}`}
      heroIntro={`Ahoj ${greeting}, na faktuře ${props.invoiceNumber} jsme opravili fakturační údaje. Opravenou najdeš v příloze.`}
      footerSignoff="Měj se hezky,"
    >
      <Text style={textStyle}>
        Číslo, datum i částka zůstávají stejné. Přiložená faktura nahrazuje předchozí verzi, tu už prosím nepoužívej.
      </Text>
      <Text style={noteStyle}>
        Pokud máš jakékoliv otázky k fakturaci, odpověz na tento email a ozveme se.
      </Text>
    </BrandLayout>
  );
}

export default InvoiceCorrected;

InvoiceCorrected.PreviewProps = {
  customerName: "Jana Nováková",
  orderId: "ord-12345",
  invoiceNumber: "2026-0042",
} satisfies InvoiceProps;