/**
 * Chat routing integration test: proves the chat.tsx refactor (extracted
 * handlers, telemetry wrapper, router on the fallthrough) did not change
 * behaviour, and that the router cannot bypass the LLM loop without a key.
 *
 * Runs against a throwaway workspace in the OS temp dir. LLM providers are
 * forced to the local fallback so no model API is called.
 *
 * Run: bun src/__tests__/chat-routing.ts   (from the repo root)
 */
import fs from "fs";
import os from "os";
import path from "path";
import { closeDb, initDb } from "../db/index";
import { insertFinancialRecord, insertFinding } from "../db/queries";
import { handleChatMessage, type ChatContext } from "../cli/commands/chat";
import { getLastTurn, resetTelemetry } from "../model/telemetry";
import type { ChatEvent, Finding, FinancialRecord } from "../model/types";

let passed = 0;
let failed = 0;
function assert(c: boolean, name: string) {
  if (c) { passed++; console.log(`  PASS: ${name}`); }
  else { failed++; console.error(`  FAIL: ${name}`); }
}

async function run(input: string, ctx: ChatContext): Promise<ChatEvent[]> {
  const out: ChatEvent[] = [];
  for await (const ev of handleChatMessage(input, ctx)) out.push(ev);
  return out;
}

function typesOf(events: ChatEvent[]): string[] {
  return events.map((e) => e.type);
}

function record(prefix: string): FinancialRecord {
  return {
    id: `${prefix}-1`,
    type: "payment",
    vendorId: "VND-1",
    amount: 100,
    currency: "INR",
    date: "2026-01-15",
    status: "cleared",
    raw: "{}",
    ingestedAt: new Date().toISOString(),
  };
}

function finding(id: string): Finding {
  return {
    id,
    fingerprint: `fp-${id}`,
    agentType: "duplicate-payments",
    vendorId: "VND-1",
    title: "duplicate payments — Anomaly Detected",
    summary: "Investigation found 2 signal(s). Same vendor, same amount, both cleared.",
    evidenceChain: "[]",
    impactAmount: 4200,
    impactCurrency: "INR",
    confidence: 0.9,
    severity: "high",
    status: "open",
    investigationEvents: "[]",
    dismissedCount: 0,
    createdAt: new Date().toISOString(),
  };
}

async function main() {
  console.log("=== Chat routing integration ===\n");

  // Force the local provider: never call a model API from a test.
  const savedGroq = process.env.GROQ_API_KEY;
  const savedOr = process.env.OPENROUTER_API_KEY;
  const savedTs = process.env.TYPESAFE_API_KEY;
  delete process.env.GROQ_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.TYPESAFE_API_KEY;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-routing-"));
  fs.mkdirSync(path.join(dir, ".audit"), { recursive: true });
  initDb(dir);
  insertFinancialRecord(record("REC"));
  insertFinding(finding("FINDING-ONE"));
  insertFinding(finding("FINDING-TWO"));

  const ctx: ChatContext = { cwd: dir };
  resetTelemetry();

  // ---- Slash commands still work, and cost nothing -------------------------
  const status = await run("/status", ctx);
  assert(
    typesOf(status).filter((t) => t === "agent_thinking").length === 3,
    "`/status` still emits three status lines"
  );
  assert(!typesOf(status).includes("llm_chunk"), "`/status` makes no LLM call");
  assert(getLastTurn()?.llmCalls === 0, "`/status` turn records zero LLM calls");
  assert(typesOf(status).includes("done"), "`/status` closes with done");

  const help = await run("/help", ctx);
  assert(help.some((e) => e.type === "help"), "`/help` returns the command list");

  const cleared = await run("/clear", ctx);
  assert(typesOf(cleared).includes("clear"), "`/clear` clears the transcript");

  // ---- Findings listing, then explain by index -----------------------------
  const findings = await run("/findings", ctx);
  const cards = findings.filter((e) => e.type === "finding_card");
  assert(cards.length === 2, `\`/findings\` emits one card per finding (${cards.length})`);
  assert(ctx.lastFindings?.length === 2, "findings listing populates the session context");

  const explain = await run("explain 1", ctx);
  const explainCards = explain.filter((e) => e.type === "finding_card");
  assert(explainCards.length === 1, "`explain 1` resolves by index from the last listing");
  assert(
    explainCards[0]?.type === "finding_card" && explainCards[0].finding.id === ctx.lastFindings?.[0]?.id,
    "`explain 1` resolves the first item in the last listing"
  );
  assert(!typesOf(explain).includes("llm_chunk"), "`explain 1` makes no LLM call");

  const explainMissing = await run("explain 99", ctx);
  assert(
    typesOf(explainMissing).includes("agent_thinking") && !typesOf(explainMissing).includes("finding_card"),
    "out-of-range index is handled without a card"
  );

  const lexicalFindings = await run("show me what you found", ctx);
  assert(
    lexicalFindings.filter((e) => e.type === "finding_card").length === 2,
    "lexical fast path still lists findings"
  );

  // ---- Fallthrough must still reach the agent loop without a JeV key ------
  const freeText = "what's eating our budget?";
  resetTelemetry();
  const noKeyRun = await run(freeText, ctx);
  const noKeyTurn = getLastTurn();
  assert(typesOf(noKeyRun).includes("agent_thinking"), "fallthrough announces its first step");
  assert(
    typesOf(noKeyRun).includes("llm_done"),
    "fallthrough still produces an LLM answer (local fallback provider)"
  );
  assert(noKeyTurn?.llmCalls === 1, `agent loop made one local provider call (${noKeyTurn?.llmCalls})`);
  assert(noKeyTurn?.routeCalls === 1, "the routing decision is recorded for the turn");
  assert(noKeyTurn?.routeDispatched === 0, "no key → the router dispatches nothing");
  assert(
    noKeyTurn?.routes[0]?.source === "lexical",
    "no key → the lexical router answered"
  );

  // ---- A broken JeV router must behave identically to no key --------------
  // This is the regression guarantee: an unreachable/failing classifier may
  // only ever add a degraded marker, never change what the user sees.
  process.env.TYPESAFE_API_KEY = "definitely-not-a-real-key";
  resetTelemetry();
  const jevDownRun = await run(freeText, ctx);
  const jevDownTurn = getLastTurn();
  process.env.TYPESAFE_API_KEY = "";

  assert(
    typesOf(jevDownRun).join(",") === typesOf(noKeyRun).join(","),
    `degraded router produces an identical event sequence (${typesOf(jevDownRun).join(",")})`
  );
  assert(jevDownTurn?.llmCalls === noKeyTurn?.llmCalls, "degraded router makes the same number of LLM calls");
  assert(jevDownTurn?.routeDispatched === 0, "degraded router dispatches nothing");
  assert(jevDownTurn?.routeDegraded === 1, "degraded router is recorded as degraded");
  const degradedMsg = jevDownRun.find((e) => e.type === "agent_thinking");
  assert(
    degradedMsg?.type !== "agent_thinking" || !degradedMsg.message.startsWith("Routing:"),
    "a degraded routing shows no surprise 'Routing:' line"
  );

  // ---- End-to-end dispatch with a mocked TypeSafe transport ---------------
  // `typesafe.ts` uses the global fetch, so patching it exercises the whole
  // real path: router → interpret → dispatch gate → chat handler.
  const realFetch = globalThis.fetch;
  function mockTypesafe(intent: string, opts: { confidence?: number; complexity?: number; agent?: string } = {}) {
    const confidence = opts.confidence ?? 0.93;
    const complexity = opts.complexity ?? 0;
    const agent = opts.agent ?? "none";
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          model: "jev-mock",
          answers: {
            intent: { type: "choice", choice: intent, confidence, probabilities: { [intent]: confidence } },
            agent: { type: "choice", choice: agent, confidence, probabilities: {} },
            complexity: { type: "score", score: complexity, confidence, probabilities: {} },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as any;
  }

  process.env.TYPESAFE_API_KEY = "mock-key";
  try {
    // A routed lookup must be served with zero LLM calls.
    mockTypesafe("list_findings");
    resetTelemetry();
    const routed = await run("what's on the list?", ctx);
    assert(
      routed.filter((e) => e.type === "finding_card").length === 2,
      "routed list_findings is served by the existing handler"
    );
    assert(!typesOf(routed).includes("llm_chunk"), "routed turn makes no LLM call");
    assert(getLastTurn()?.llmCalls === 0, "routed turn records zero LLM calls");
    assert(getLastTurn()?.routeDispatched === 1, "routed turn is recorded as dispatched");
    assert(
      getLastTurn()?.routes[0]?.source === "jev",
      "routed turn attributes the decision to the classifier"
    );
    assert(
      routed.some((e) => e.type === "agent_thinking" && e.message.startsWith("Routing:")),
      "routed turn tells the user it took a direct lookup"
    );

    // Status and explain intents take their own handlers.
    mockTypesafe("workspace_status");
    const routedStatus = await run("how much data have you got?", ctx);
    assert(
      typesOf(routedStatus).filter((t) => t === "agent_thinking").length === 4,
      "routed workspace_status emits a Routing line plus three status lines"
    );

    mockTypesafe("explain_finding");
    const routedExplain = await run("what's the evidence for finding 1?", ctx);
    assert(
      routedExplain.filter((e) => e.type === "finding_card").length === 1,
      "routed explain_finding resolves the referenced finding"
    );

    // Confident intent but unrecoverable argument → must fall back, not guess.
    mockTypesafe("ingest_file");
    resetTelemetry();
    const noArgument = await run("please load something for me", ctx);
    assert(
      typesOf(noArgument).includes("llm_done"),
      "an unrecoverable argument falls through to the agent loop"
    );
    assert(getLastTurn()?.llmCalls === 1, "fallback after a failed extraction still calls the model once");
    assert(
      noArgument.some(
        (e) => e.type === "agent_thinking" && e.message.includes("couldn't tell which one")
      ),
      "the fallback explains itself instead of guessing"
    );

    // Low confidence → never dispatched, even for a lookup intent.
    mockTypesafe("list_findings", { confidence: 0.2 });
    resetTelemetry();
    const unsure = await run("what's on the list?", ctx);
    assert(typesOf(unsure).includes("llm_done"), "low-confidence routing falls through to the agent loop");
    assert(getLastTurn()?.routeDispatched === 0, "low-confidence routing dispatches nothing");

    // Reasoning intent → never dispatched, whatever the confidence.
    mockTypesafe("analyze_open", { confidence: 0.99, complexity: 2 });
    resetTelemetry();
    const reasoning = await run("what's eating our budget?", ctx);
    assert(typesOf(reasoning).includes("llm_done"), "analyze_open always reaches the agent loop");
    assert(getLastTurn()?.routeDispatched === 0, "analyze_open dispatches nothing");
    assert(getLastTurn()?.routeDegraded === 0, "a successful classification is not marked degraded");
  } finally {
    globalThis.fetch = realFetch;
    process.env.TYPESAFE_API_KEY = "";
    delete process.env.TYPESAFE_API_KEY;
  }

  // ---- Telemetry hygiene ---------------------------------------------------
  resetTelemetry();
  const digestTurns = await run("/digest", ctx);
  assert(getLastTurn()?.llmCalls !== undefined, "every turn closes with a snapshot");
  assert(typesOf(digestTurns).includes("done"), "`/digest` closes with done");

  // ---- Cleanup -------------------------------------------------------------
  closeDb();
  if (savedGroq === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = savedGroq;
  if (savedOr === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = savedOr;
  if (savedTs === undefined) delete process.env.TYPESAFE_API_KEY; else process.env.TYPESAFE_API_KEY = savedTs;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => { console.error("FAILED:", err); process.exit(1); });
