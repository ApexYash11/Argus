import { registerAgent } from "./supervisor";
import { generateFinding } from "./nodes/generate-finding";
import { computeQualityPenalty, extractQualityFlags } from "./nodes/score-confidence";
import type { Comparison, Evidence, FinancialRecord, ContractTerms } from "../model/types";
import { getFinancialRecordsByType, getAllContractTerms } from "../db/queries";

function invoicePeriod(date: string, frequency: ContractTerms["billingFrequency"]): string {
  if (frequency === "monthly") return date.slice(0, 7);
  if (frequency === "quarterly") return `${date.slice(0, 4)}-Q${Math.ceil(Number(date.slice(5, 7)) / 3)}`;
  return date.slice(0, 4);
}

interface Excess {
  confidence: number;
  vendorId: string;
  period: string;
  amount: number;
  currency: string;
  comparisons: Comparison[];
  evidence: Evidence[];
}

// Multiply in decimal integers so a half-paisa allowance always rounds up.
function periodCeiling(basePrice: number, percent: number): number {
  const [mantissa, exponent = "0"] = percent.toString().split("e");
  const [whole, fraction = ""] = mantissa!.split(".");
  const places = fraction.length - Number(exponent);
  const numerator = BigInt(whole + fraction) * 10n ** BigInt(Math.max(0, -places));
  const denominator = 100n * 10n ** BigInt(Math.max(0, places));
  const base = BigInt(Math.round(basePrice * 100));
  return Number(base + (base * numerator + denominator / 2n) / denominator);
}

export function checkContractBilling(invoices: FinancialRecord[], contracts: ContractTerms[]) {
  const excesses: Excess[] = [];
  const reviews = new Set<string>();
  const byVendor = new Map(contracts.map(contract => [contract.vendorId.toLowerCase(), contract]));
  const buckets = new Map<ContractTerms, Map<string, FinancialRecord[]>>();
  for (const contract of contracts) {
    if (contract.basePrice === null || contract.reviewReason) {
      reviews.add(`${contract.vendorId} (${contract.extractedFrom}): ${contract.reviewReason ?? "Unreadable base fee"}`);
    }
  }
  for (const invoice of invoices) {
    if (invoice.status === "cancelled") continue;
    const contract = byVendor.get(invoice.vendorId.toLowerCase());
    if (!contract) {
      reviews.add(`${invoice.vendorId}: no contract on file`);
      continue;
    }
    if (contract.basePrice === null || contract.reviewReason) continue;
    const period = invoicePeriod(invoice.periodStart ?? invoice.date, contract.billingFrequency);
    const periods = buckets.get(contract) ?? new Map<string, FinancialRecord[]>();
    buckets.set(contract, periods);
    const group = periods.get(period) ?? [];
    group.push(invoice);
    periods.set(period, group);
  }
  for (const [contract, periods] of buckets) {
    if (contract.basePrice === null) continue;
    // Round the contractual cap once to minor units; sum invoices in minor units.
    const percent = contract.escalationClause ?? 0;
    if (!Number.isFinite(percent) || percent < 0 || contract.basePrice < 0 ||
        !Number.isSafeInteger(Math.round(contract.basePrice * 100))) {
      reviews.add(`${contract.vendorId}: invalid fee or escalation`);
      continue;
    }
    const cap = periodCeiling(contract.basePrice, percent);
    for (const [period, group] of periods) {
      const currency = contract.currency ?? group[0]!.currency;
      if (group.some(invoice => invoice.currency !== currency)) {
        reviews.add(`${contract.vendorId} (${period}): currency mismatch`);
        continue;
      }
      const billed = group.reduce((sum, invoice) => sum + Math.round(invoice.amount * 100), 0);
      if (!Number.isSafeInteger(billed) || !Number.isSafeInteger(cap)) {
        reviews.add(`${contract.vendorId} (${period}): amount outside supported precision`);
        continue;
      }
      if (billed <= cap) continue;
      const amount = (billed - cap) / 100;
      excesses.push({
        vendorId: contract.vendorId, period, currency, amount,
        confidence: Math.max(0, 0.85 - computeQualityPenalty(extractQualityFlags(group))),
        comparisons: [{
          label: `${contract.vendorId} (${period})`,
          expected: `${currency} ${(cap / 100).toFixed(2)} ceiling (${percent}% escalation)`,
          actual: `${currency} ${(billed / 100).toFixed(2)} billed`,
          delta: `${currency} ${amount.toFixed(2)} above ceiling`,
        }],
        evidence: [
          { key: "contract", value: `Base ${contract.basePrice}, ${percent}% escalation, ${contract.billingFrequency}`, sourceDocId: contract.extractedFrom },
          ...group.map(invoice => ({ key: invoice.id, value: `${invoice.currency} ${invoice.amount} on ${invoice.date}`, sourceDocId: invoice.sourceDocId ?? invoice.id })),
        ],
      });
    }
  }
  return { excesses, reviews: [...reviews] };
}

registerAgent("vendor-overbilling", {
  singlePass: true,
  async classify(ctx) {
    const { excesses, reviews } = checkContractBilling(getFinancialRecordsByType("invoice"), getAllContractTerms());
    for (const reason of reviews) ctx.emit({ type: "step", agent: ctx.agentType, message: `Contract review required: ${reason}` });
    ctx.state._cache = { excesses };
    ctx.state._skip = excesses.length === 0;
  },
  async retrieve() {},
  async compare(ctx) {
    const excesses = ctx.state._cache!.excesses as Excess[];
    return excesses.flatMap(excess => excess.comparisons);
  },
  async score(ctx) {
    const excesses = ctx.state._cache!.excesses as Excess[];
    return { score: excesses.reduce((best, e) => Math.max(best, e.confidence), 0), reason: "Billed period total exceeds the contract ceiling" };
  },
  async generate(ctx) {
    for (const excess of ctx.state._cache!.excesses as Excess[]) {
      if (excess.confidence >= ctx.state.effectiveFloor!) await generateFinding(ctx, excess);
    }
  },
});
