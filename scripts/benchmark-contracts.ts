import "../src/ingest/dom-shim";
import assert from "node:assert/strict";
import { checkContractBilling } from "../src/agents/vendor-overbilling";
import { parseContractText } from "../src/ingest/contract-parser";
import type { ContractTerms, FinancialRecord } from "../src/model/types";

// Hand-labeled scenario families. Amounts are expected excesses, in minor units.
interface Scenario { fee: string; bills: number[]; expected: number | "review"; currency?: string }
const standard = "Monthly fee: INR 10,000\n5% annual escalation";
const scenarios: Scenario[] = [
  { fee: standard, bills: [10000], expected: 0 },
  { fee: standard, bills: [5500, 5000], expected: 0 },
  { fee: standard, bills: [10500.01], expected: 1 },
  { fee: standard, bills: [5500, 5200], expected: 20000 },
  { fee: "Annual fee: ₹2,000\nEscalation: 0.5%", bills: [2010.01], expected: 1 },
  { fee: "Quarterly fee: INR 1500", bills: [500, 500, 500], expected: 0 },
  { fee: "Monthly fee: INR 0", bills: [3], expected: 300 },
  { fee: "Monthly fee: INR 10,00O", bills: [99999], expected: "review" },
  { fee: "Monthly fee: as agreed", bills: [8000], expected: "review" },
  { fee: "Monthly fee: INR 2,000\nEscalation: variable", bills: [3000], expected: "review" },
  { fee: standard, bills: [12000], currency: "USD", expected: "review" },
  { fee: "Base price: INR 100\nBilled monthly", bills: [100.01], expected: 1 },
];
const contracts: ContractTerms[] = [];
const invoices: FinancialRecord[] = [];
const expected = new Map<string, number | "review">();
for (let i = 0; i < 12000; i++) {
  const scenario = scenarios[i % scenarios.length]!;
  const vendorId = `vendor-${i}`;
  contracts.push({ vendorId, ...parseContractText(scenario.fee), extractedAt: "2026-05-01", extractedFrom: `${vendorId}.pdf` });
  expected.set(vendorId, scenario.expected);
  scenario.bills.forEach((amount, j) => {
    const date = `2026-05-0${j + 1}`;
    invoices.push({ id: `${vendorId}-${j}`, vendorId, date, type: "invoice", amount,
      currency: scenario.currency ?? "INR", status: "pending", raw: "{}", ingestedAt: date });
  });
}
function compare() { return checkContractBilling(invoices, contracts); }
const result = compare();
const claims = new Map(result.excesses.map(e => [e.vendorId, Math.round(e.amount * 100)]));
const reviews = new Set(result.reviews.map(r => r.split(/[ :]/)[0]));
let tp = 0, fp = 0, fn = 0, missedReviews = 0, extraReviews = 0, wrongAmounts = 0;
for (const [vendor, label] of expected) {
  const positive = typeof label === "number" && label > 0;
  if (claims.has(vendor)) {
    if (positive) tp++; else fp++;
    if (positive && claims.get(vendor) !== label) wrongAmounts++;
  } else if (positive) fn++;
  if (label === "review" && !reviews.has(vendor)) missedReviews++;
  if (label !== "review" && reviews.has(vendor)) extraReviews++;
}
const timings: number[] = [];
for (let run = 0; run < 11; run++) {
  const start = performance.now();
  compare();
  timings.push(performance.now() - start);
}
timings.sort((a,b) => a-b);
console.log(JSON.stringify({scenarioFamilies: scenarios.length, vendorPeriods: expected.size, invoiceRows: invoices.length,
  truePositives: tp, falsePositives: fp, falseNegatives: fn, reviews: reviews.size, missedReviews, extraReviews,
  wrongAmounts, duplicateClaims: result.excesses.length - claims.size,
  precision: tp / (tp + fp), recall: tp / (tp + fn),
  comparisonMedianMs: +timings[5]!.toFixed(1), comparisonP95Ms: +timings[10]!.toFixed(1)}, null, 2));
assert.equal(fp + fn + missedReviews + extraReviews + wrongAmounts, 0);
assert.equal(result.excesses.length, claims.size);
