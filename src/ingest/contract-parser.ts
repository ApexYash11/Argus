import fs from "node:fs";
import { extractPdf } from "./pdf-extractor";
import { runNamed } from "../db/index";
import type { ContractTerms } from "../model/types";

type ParsedTerms = Pick<ContractTerms, "basePrice" | "billingFrequency" | "currency" | "escalationClause" | "reviewReason">;

export function parseContractText(text: string): ParsedTerms {
  const feeLabel = /\b(base\s+(?:price|fee)|monthly\s+fee|quarterly\s+fee|annual\s+fee|subscription\s+fee)\b/gi;
  const labels = [...text.matchAll(feeLabel)];
  const label = labels[0];
  const afterLabel = label ? text.slice(label.index + label[0].length) : "";
  // Read a whole monetary token. Refuse partial matches such as "10,00O".
  const token = afterLabel.match(/^\s*:?\s*(INR|USD|EUR|₹|\$|€)?[ \t]*(\d[\d,.]*)/i);
  const suffix = afterLabel.slice(token?.[0].length ?? 0);
  const unsupportedFee = /^[\w]|^[ \t]*(?:[%\d–—-]|(?:per\s+|\/)\s*(?:seat|unit|user|hour|day)|to\s+\d)/i.test(suffix);
  const amount = token?.[2];
  const validAmount = amount && /^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})(?:\.\d{1,2})?$/.test(amount);
  const basePrice = labels.length === 1 && validAmount && !unsupportedFee ? Number(amount.replaceAll(",", "")) : null;
  const unit = token?.[1]?.toUpperCase();
  const currency = ({ "₹": "INR", "$": "USD", "€": "EUR" } as Record<string, string>)[unit ?? ""] ?? unit;
  const cadence = text.match(/\b(?:billing\s+frequency|billed)\s*[:;]?\s*(monthly|quarterly|yearly|annually|annual|month)\b/i)?.[1] ?? label?.[0] ?? "";
  const billingFrequency = /quarter/i.test(cadence) ? "quarterly" : /annual|year/i.test(cadence) ? "yearly" : "monthly";
  const before = /(\d+(?:\.\d+)?)\s*%\s*(?:annual\s+)?(?:escalation|increase)\b/i;
  const after = /\b(?:escalation|increase)(?:\s+(?:rate|clause|of|by))?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*%/i;
  const rate = text.match(before)?.[1] ?? text.match(after)?.[1];
  let reviewReason: string | undefined;
  if (basePrice === null || !Number.isSafeInteger(Math.round(basePrice * 100))) {
    reviewReason = "Missing, ambiguous or unreadable base fee";
  } else if (/\b(?:escalation|increase)\b/i.test(text) && (!rate || (text.match(/%/g) ?? []).length !== 1)) {
    reviewReason = "Unresolved escalation clause";
  }
  return { basePrice, currency, billingFrequency, escalationClause: rate === undefined ? undefined : Number(rate), reviewReason };
}

export async function extractContractTerms(vendorId: string, filePath: string): Promise<ContractTerms> {
  await fs.promises.access(filePath, fs.constants.R_OK);
  const result = await extractPdf(filePath);
  const terms = parseContractText(result.text);
  if (result.error) terms.reviewReason = result.error;
  const extractedAt = new Date().toISOString();
  runNamed(
    `INSERT INTO contract_terms (vendor_id, base_price, billing_frequency, escalation_clause, currency, review_reason, extracted_from, extracted_at)
     VALUES ($vendor, $fee, $frequency, $rate, $currency, $reason, $source, $at)
     ON CONFLICT(vendor_id) DO UPDATE SET base_price=excluded.base_price, billing_frequency=excluded.billing_frequency,
       escalation_clause=excluded.escalation_clause, currency=excluded.currency, review_reason=excluded.review_reason,
       extracted_from=excluded.extracted_from, extracted_at=excluded.extracted_at`,
    { $vendor: vendorId, $fee: terms.basePrice, $frequency: terms.billingFrequency, $rate: terms.escalationClause ?? null,
      $currency: terms.currency ?? null, $reason: terms.reviewReason ?? null, $source: filePath, $at: extractedAt }
  );
  return { ...terms, vendorId, extractedFrom: filePath, extractedAt };
}
