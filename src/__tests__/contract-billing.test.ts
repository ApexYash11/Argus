import "../ingest/dom-shim";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseContractText } from "../ingest/contract-parser";
import { checkContractBilling } from "../agents/vendor-overbilling";
import { closeDb, initDb } from "../db";
import { getAllContractTerms, getContractTermsByVendor, getFindings } from "../db/queries";
import type { FinancialRecord } from "../model/types";

const standard = "Monthly fee: ₹10,000\n5% annual escalation";
function invoice(amount: number, day = "2026-05-05", currency = "INR"): FinancialRecord {
  return { id: crypto.randomUUID(), vendorId: "Acme", type: "invoice", date: day, amount,
    currency, status: "pending", raw: "{}", ingestedAt: day };
}

function check(text: string, invoices: FinancialRecord[]) {
  return checkContractBilling(invoices, [{ vendorId: "Acme", extractedFrom: "contract.pdf",
    extractedAt: "2026-05-01", ...parseContractText(text) }]);
}

describe("contract billing", () => {
  test("5% on ₹10,000 permits ₹10,500 and flags only the excess above it", () => {
    expect(parseContractText(standard).escalationClause).toBe(5);
    for (const amount of [10000, 10250, 10499.99, 10500]) {
      expect(check(standard, [invoice(amount)])).toEqual({ excesses: [], reviews: [] });
    }
    const excess = check(standard, [invoice(10500.01)]).excesses;
    expect(excess).toHaveLength(1);
    expect(excess[0]?.amount).toBe(0.01);
    expect(excess[0]?.comparisons[0]?.expected).toContain("10500.00");
  });

  test("uncertain terms require review without creating a financial claim", () => {
    for (const text of ["Monthly fee: TBD", "Monthly fee: INR 10,00O", "Monthly fee: 1,25",
      "Monthly fee: 10 000", "Monthly fee: ₹100 per user", "Monthly fee: 100–200",
      "Monthly fee: contact sales\nEscalation: 5%", "Monthly fee: ₹100\nAnnual fee: ₹1200",
      "Monthly fee: ₹100\nEscalation: as agreed"]) {
      const result = check(text, [invoice(100000)]);
      expect(result.reviews).toHaveLength(1);
      expect(result.excesses).toEqual([]);
    }
    expect(check("Monthly fee: INR 0", [invoice(1)]).excesses[0]?.amount).toBe(1);
  });

  test("split invoices share the period allowance and a new quarter resets it", () => {
    const terms = "Quarterly fee: INR 10,000\nEscalation: 5%";
    const result = check(terms, [invoice(5500, "2026-04-01"), invoice(5100, "2026-06-30"), invoice(10500, "2026-07-01")]);
    expect(result.excesses.map(e => [e.period, e.amount])).toEqual([["2026-Q2", 100]]);
    expect(result.excesses[0]?.evidence).toHaveLength(3);
  });

  test("fractional percentages, credits, cancelled invoices and currency mismatches", () => {
    const halfPaisa = "Monthly fee: ₹205\nEscalation: 0.1%";
    expect(check(halfPaisa, [invoice(205.21)]).excesses).toEqual([]);
    expect(check(halfPaisa, [invoice(205.22)]).excesses[0]?.amount).toBe(0.01);
    const terms = "Annual fee: INR 1,000\nEscalation: 0.5%";
    expect(check(terms, [invoice(1005)]).excesses).toEqual([]);
    expect(check(terms, [invoice(1010), invoice(-5)]).excesses).toEqual([]);
    expect(check(terms, [{ ...invoice(9999), status: "cancelled" }]).excesses).toEqual([]);
    expect(check(terms, [invoice(1900, undefined, "USD")]).reviews).toHaveLength(1);
  });

  test("legacy missing fees migrate to review, preserving positive fees and percentage points", () => {
    const root = mkdtempSync(path.join(tmpdir(), "argus-legacy-"));
    try {
      mkdirSync(path.join(root, ".audit"));
      const old = new Database(path.join(root, ".audit", "spend-auditor.db"));
      old.exec(`CREATE TABLE contract_terms(vendor_id TEXT PRIMARY KEY, base_price REAL NOT NULL,
        billing_frequency TEXT NOT NULL, escalation_clause REAL, volume_discounts TEXT, payment_terms TEXT,
        scope_of_services TEXT, extracted_from TEXT, extracted_at TEXT);
        INSERT INTO contract_terms VALUES('Acme',0,'monthly',5,NULL,'net30',NULL,'a.pdf','yesterday'),
          ('Other',10000,'monthly',5,NULL,NULL,NULL,'b.pdf','yesterday');`);
      old.close();
      initDb(root);
      initDb(root);
      expect(getContractTermsByVendor("Acme")).toMatchObject({basePrice: null, paymentTerms: "net30"});
      expect(getContractTermsByVendor("Other")).toMatchObject({basePrice: 10000, escalationClause: 5});
      const result = checkContractBilling([invoice(999999)], getAllContractTerms());
      expect(result.reviews).toHaveLength(1);
      expect(result.excesses).toHaveLength(0);
    } finally { closeDb(); rmSync(root, { recursive: true, force: true }); }
  });
});

// A small real, text-based PDF. Byte offsets are exact because fixture text is ASCII.
function writePdf(file: string, lines: string[]) {
  const stream = "BT /F1 12 Tf 50 750 Td " + lines.map(line => `(${line}) Tj 0 -18 Td`).join(" ") + " ET";
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
  let pdf = "%PDF-1.4\n";
  const offsets = ["0000000000 65535 f "];
  for (const [i, obj] of objects.entries()) {
    offsets.push(String(pdf.length).padStart(10, "0") + " 00000 n ");
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  }
  const start = pdf.length;
  pdf += `xref\n0 6\n${offsets.join("\n")}\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  writeFileSync(file, pdf);
}

test("CLI imports a real PDF, persists review, accepts a correction and deduplicates reruns", () => {
  const root = mkdtempSync(path.join(tmpdir(), "argus-contract-cli-"));
  const workspace = path.join(root, "invoices");
  mkdirSync(workspace);
  const cli = path.resolve(import.meta.dir, "../cli/index.tsx");
  function run(...args: string[]) {
    const result = Bun.spawnSync([process.execPath, cli, ...args], {cwd: workspace,
      env: {...process.env, OPENROUTER_API_KEY: "", GROQ_API_KEY: "", ARGUS_WEBHOOK_URL: ""}});
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  }
  try {
    const contract = path.join(root, "agreement.pdf");
    writePdf(path.join(workspace, "bill.pdf"), ["Vendor: Acme", "Invoice no: A123", "Date: 05/05/2026", "Total: 10600"]);
    run("audit", ".", "--type", "vendor-overbilling");
    writeFileSync(contract, "%PDF-1.4\nUnreadable PDF fixture\n");
    expect(run("contract", contract, "--vendor", "Acme")).toContain("review required");
    writePdf(contract, ["Monthly fee: to be agreed", "Annual escalation: 5%"]);
    expect(run("contract", contract, "--vendor", "Acme")).toContain("review required");
    expect(run("contract", "--review")).toContain("Acme");
    expect(run("audit", ".", "--type", "vendor-overbilling")).toContain("Contract review required");
    initDb(workspace);
    expect(getFindings()).toHaveLength(0);
    closeDb();
    writePdf(contract, ["Monthly fee: INR 10,000", "Annual escalation: 5%"]);
    expect(run("contract", contract, "--vendor", "Acme")).toContain("escalation 5%");
    expect(run("contract", "--review")).toContain("0 contract(s)");
    run("audit", ".", "--type", "vendor-overbilling");
    run("audit", ".", "--type", "vendor-overbilling");
    initDb(workspace);
    const findings = getFindings();
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({impactCurrency: "INR", impactAmount: 100});
    expect(findings[0]?.summary).toContain("10500.00");
  } finally { closeDb(); rmSync(root, {recursive: true, force: true}); }
}, 60000);
