/**
 * Intent router verification: lexical fallback contract, Jev routing against a
 * stubbed classifier, fail-open behaviour, and the zero-drift gate.
 * No DB writes. Classifier calls are mocked; one connectivity check uses the
 * real transport against an unreachable endpoint and must degrade, not throw.
 *
 * Run: bun src/__tests__/router.ts   (from the repo root)
 */
import fs from "fs";
import path from "path";
import {
  DETERMINISTIC_INTENTS,
  JevRouter,
  LexicalRouter,
  MAX_DETERMINISTIC_COMPLEXITY,
  MIN_ROUTE_CONFIDENCE,
  ROUTE_INTENTS,
  buildQuestions,
  detectAgentFromQuery,
  interpret,
  pickRouter,
  shouldDispatchDeterministically,
  toRouteRecord,
  type IntentRouter,
  type RouteIntent,
} from "../model/router";
import { isTypesafeEnabled, resolveTypesafeModel, type SystemOneFn, type ChoiceQuestion } from "../llm/typesafe";
import { beginTurn, endTurn, getLastTurn, recordRoute, resetTelemetry, snapshot } from "../model/telemetry";

let passed = 0;
let failed = 0;
function assert(c: boolean, name: string) {
  if (c) { passed++; console.log(`  PASS: ${name}`); }
  else { failed++; console.error(`  FAIL: ${name}`); }
}

interface FixtureCase {
  input: string;
  expectIntent: RouteIntent;
  expectAgent?: string;
  lexicalFastPath: boolean;
  knownMisroute?: boolean;
}

function loadFixture(): FixtureCase[] {
  const file = path.join("test-data", "routing-fixture.json");
  const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as { cases: FixtureCase[] };
  return parsed.cases;
}

/** A classifier that always answers correctly, to validate the plumbing. */
function perfectStub(cases: FixtureCase[], confidence = 0.95): { fn: SystemOneFn; calls: () => number } {
  const byInput = new Map(cases.map((c) => [c.input.trim().toLowerCase(), c]));
  let calls = 0;
  const fn: SystemOneFn = async ({ state }) => {
    calls++;
    const hit = byInput.get(state.trim().toLowerCase());
    const intent = hit?.expectIntent ?? "analyze_open";
    const agent = hit?.expectAgent ?? "none";
    const complexity = DETERMINISTIC_INTENTS.includes(intent) ? 0 : 2;
    return {
      model: "jev-stub",
      answers: {
        intent: { type: "choice", choice: intent, confidence, probabilities: { [intent]: confidence } },
        agent: { type: "choice", choice: agent, confidence, probabilities: { [agent]: confidence } },
        complexity: { type: "score", score: complexity, confidence },
      },
    };
  };
  return { fn, calls: () => calls };
}

/** An answer set with a single field replaced, for degradation tests. */
function answersWith(overrides: Record<string, unknown>): any {
  return {
    intent: { type: "choice", choice: "list_findings", confidence: 0.9, probabilities: {} },
    agent: { type: "choice", choice: "none", confidence: 0.9, probabilities: {} },
    complexity: { type: "score", score: 0, confidence: 0.9 },
    ...overrides,
  };
}

async function main() {
  console.log("=== Intent router verification ===\n");
  process.env.TYPESAFE_API_KEY = "";
  resetTelemetry();

  const cases = loadFixture();
  console.log(`  fixture: ${cases.length} labelled phrasings`);

  // ---- Fixture sanity ----------------------------------------------------
  assert(cases.length >= 50, `fixture has at least 50 cases (${cases.length})`);
  const badIntent = cases.filter((c) => !ROUTE_INTENTS.includes(c.expectIntent));
  assert(badIntent.length === 0, `all expected intents are valid (${badIntent.length} invalid)`);
  const alreadyFree = cases.filter((c) => c.lexicalFastPath);
  const needsRouter = cases.filter((c) => !c.lexicalFastPath);
  assert(alreadyFree.length > 0 && needsRouter.length > 0, "fixture covers both fast-path and fallthrough");

  // ---- LexicalRouter: the fail-open contract -------------------------------
  const lexical = new LexicalRouter();
  assert(lexical.name === "lexical", "lexical router reports its name");

  let lexicalMatched = 0;
  for (const c of alreadyFree) {
    const d = await lexical.route(c.input);
    if (d.intent !== "analyze_open") lexicalMatched++;
    assert(d.source === "lexical" && d.degraded === false, `lexical decision is not degraded: ${c.input}`);
  }
  assert(
    lexicalMatched === alreadyFree.length,
    `lexical router resolves every fast-path phrasing (${lexicalMatched}/${alreadyFree.length})`
  );

  // The invariant that matters: whatever a lexical decision says, it can never
  // bypass the LLM loop. Lexical may know MORE intents than chat.tsx's regex
  // ladder (e.g. "summarize ..." has no CLI fast path), which is fine — the
  // `source === "jev"` gate makes it inert.
  let lexicalOverreach = 0;
  for (const c of needsRouter) {
    const d = await lexical.route(c.input);
    if (shouldDispatchDeterministically(d)) lexicalOverreach++;
    if (d.degraded) lexicalOverreach++;
  }
  assert(
    lexicalOverreach === 0,
    `lexical router never claims a fallthrough turn (${lexicalOverreach} overreaches)`
  );

  // Document the pre-existing misroutes the legacy regex ladder causes. These
  // are unreachable by the router (the fast path wins first), so this is a
  // recorded limitation, not something the router can fix.
  const misroutes = cases.filter((c) => c.knownMisroute);
  assert(misroutes.length >= 3, `fixture records known legacy misroutes (${misroutes.length})`);
  for (const c of misroutes) {
    const d = await lexical.route(c.input);
    assert(
      d.intent !== c.expectIntent,
      `legacy regex still misroutes "${c.input}" (got ${d.intent}, want ${c.expectIntent})`
    );
  }

  // ---- The zero-drift gate ------------------------------------------------
  const baseDecision = {
    intent: "list_findings" as RouteIntent,
    agent: null,
    complexity: 0,
    confidence: 1,
    source: "jev" as const,
    degraded: false,
    reason: "",
    latencyMs: 0,
  };
  assert(shouldDispatchDeterministically(baseDecision), "jev + deterministic + confident + simple → dispatch");
  assert(
    !shouldDispatchDeterministically({ ...baseDecision, source: "lexical" }),
    "lexical source never dispatches (no-API-key behaviour is unchanged)"
  );
  assert(
    !shouldDispatchDeterministically({ ...baseDecision, confidence: MIN_ROUTE_CONFIDENCE - 0.01 }),
    "confidence below the floor does not dispatch"
  );
  assert(
    shouldDispatchDeterministically({ ...baseDecision, confidence: MIN_ROUTE_CONFIDENCE }),
    "confidence exactly at the floor dispatches"
  );
  assert(
    !shouldDispatchDeterministically({ ...baseDecision, complexity: MAX_DETERMINISTIC_COMPLEXITY + 1 }),
    "edge-case complexity does not dispatch"
  );
  assert(shouldDispatchDeterministically({ ...baseDecision, complexity: MAX_DETERMINISTIC_COMPLEXITY }), "max complexity dispatches");
  assert(!shouldDispatchDeterministically({ ...baseDecision, intent: "analyze_open" }), "analyze_open never dispatches");
  assert(!shouldDispatchDeterministically({ ...baseDecision, intent: "smalltalk" }), "smalltalk never dispatches");
  assert(
    !shouldDispatchDeterministically({ ...baseDecision, degraded: true, source: "lexical" }),
    "a degraded decision never dispatches"
  );

  // ---- JevRouter with a perfect classifier (plumbing, not model quality) ---
  const stub = perfectStub(cases);
  const jev = new JevRouter({ systemOne: stub.fn });
  assert(jev.name === "jev", "jev router reports its name");

  let jevCorrect = 0;
  let newlyDispatched = 0;
  for (const c of needsRouter) {
    const d = await jev.route(c.input);
    if (d.intent === c.expectIntent) jevCorrect++;
    if (c.expectAgent && d.agent === c.expectAgent) jevCorrect++;
    if (shouldDispatchDeterministically(d)) newlyDispatched++;
  }
  assert(
    jevCorrect >= needsRouter.length,
    `perfect classifier routes every fallthrough correctly (${jevCorrect} checks over ${needsRouter.length} cases)`
  );
  assert(
    newlyDispatched > 0,
    `fallthrough turns now served without an LLM call (${newlyDispatched}/${needsRouter.length})`
  );
  assert(
    newlyDispatched < needsRouter.length,
    `reasoning phrasings still reach the agent loop (${needsRouter.length - newlyDispatched} escalated)`
  );
  assert(stub.calls() === needsRouter.length, `one classifier call per uncached turn (${stub.calls()})`);

  // ---- Fail-open: every failure mode degrades, never throws ----------------
  const failureModes: Array<[string, SystemOneFn]> = [
    ["throws", async () => { throw new Error("boom"); }],
    ["network timeout", async () => { throw new Error("TypeSafe API error (503): unavailable"); }],
    ["empty answers", async () => ({ model: "x", answers: {} })],
    ["unknown intent", async () => ({ model: "x", answers: answersWith({ intent: { type: "choice", choice: "nonsense", confidence: 0.9, probabilities: {} } }) })],
    ["wrong answer type", async () => ({ model: "x", answers: answersWith({ intent: { type: "noul", noul: 0.9 } }) })],
    ["null answers", async () => ({ model: "x", answers: null as any })],
  ];
  for (const [label, fn] of failureModes) {
    const router = new JevRouter({ systemOne: fn });
    const d = await router.route("what's eating our budget?");
    assert(d.degraded === true, `${label} → marked degraded`);
    assert(d.source === "lexical", `${label} → fell back to lexical router`);
    assert(d.reason.includes("jev unavailable"), `${label} → reason records the failure`);
    assert(!shouldDispatchDeterministically(d), `${label} → never dispatched`);
  }

  // Abort is treated as a failure, not a crash.
  const aborted = new AbortController();
  aborted.abort();
  const abortingRouter = new JevRouter({
    systemOne: async ({ signal }) => {
      if (signal?.aborted) throw new Error("aborted");
      return { model: "x", answers: answersWith({}) };
    },
  });
  const abortDecision = await abortingRouter.route("findings please", aborted.signal);
  assert(abortDecision.degraded === true, "aborted request degrades instead of throwing");

  // A custom fallback is honoured.
  const spyFallback: IntentRouter = {
    name: "lexical",
    async route() {
      return { ...baseDecision, intent: "workspace_status", source: "lexical" as const, confidence: 1 };
    },
  };
  const withFallback = new JevRouter({ systemOne: async () => { throw new Error("nope"); }, fallback: spyFallback });
  const fbDecision = await withFallback.route("how is it going");
  assert(fbDecision.intent === "workspace_status" && fbDecision.degraded, "custom fallback is used on failure");

  // ---- Caching ------------------------------------------------------------
  const cacheStub = perfectStub(cases);
  const cached = new JevRouter({ systemOne: cacheStub.fn });
  await cached.route("who are we paying twice?");
  const second = await cached.route("  WHO are we paying twice?  ");
  assert(cacheStub.calls() === 1, `normalised repeat is served from cache (${cacheStub.calls()} calls)`);
  assert(second.latencyMs === 0 && second.reason.includes("cached"), "cache hit reports zero latency");

  const boundedStub = perfectStub(cases);
  const bounded = new JevRouter({ systemOne: boundedStub.fn, cacheLimit: 1 });
  await bounded.route("any duplicate payments this quarter?");
  await bounded.route("who are we paying twice?");
  assert(boundedStub.calls() === 2, `cache evicts at its limit (${boundedStub.calls()} calls)`);

  const noCacheStub = perfectStub(cases);
  const noCache = new JevRouter({ systemOne: noCacheStub.fn, cacheLimit: 0 });
  await noCache.route("who are we paying twice?");
  await noCache.route("who are we paying twice?");
  assert(noCacheStub.calls() === 2, "cacheLimit 0 disables caching");

  // ---- pickRouter mirrors pickProvider ------------------------------------
  delete process.env.TYPESAFE_API_KEY;
  assert(pickRouter() instanceof LexicalRouter, "no key → lexical router");
  assert(!isTypesafeEnabled(), "isTypesafeEnabled false without key");

  process.env.TYPESAFE_API_KEY = "test-typesafe";
  assert(pickRouter() instanceof JevRouter, "key present → jev router");
  assert(isTypesafeEnabled(), "isTypesafeEnabled true with key");

  // Even with a key, a broken classifier cannot break a turn: this exercises
  // the real transport against an unreachable endpoint, which must degrade.
  const realWithKey = await pickRouter().route("what's eating our budget?");
  assert(realWithKey.intent === "analyze_open", "unreachable API degrades to the agent loop");
  assert(realWithKey.degraded === true, "unreachable API is reported as degraded");
  delete process.env.TYPESAFE_API_KEY;

  // ---- Model resolution ---------------------------------------------------
  const savedModel = process.env.TYPESAFE_MODEL;
  delete process.env.TYPESAFE_MODEL;
  assert(resolveTypesafeModel() === "jev-latest", "default model is jev-latest");
  process.env.TYPESAFE_MODEL = "jev-pinned";
  assert(resolveTypesafeModel() === "jev-pinned", "TYPESAFE_MODEL pin respected");
  process.env.TYPESAFE_MODEL = "   ";
  assert(resolveTypesafeModel() === "jev-latest", "blank pin falls back to jev-latest");
  if (savedModel === undefined) delete process.env.TYPESAFE_MODEL; else process.env.TYPESAFE_MODEL = savedModel;

  // ---- Question catalogue cannot drift from ROUTE_INTENTS -----------------
  const questions = buildQuestions();
  const intentQ = questions["intent"] as ChoiceQuestion;
  const agentQ = questions["agent"] as ChoiceQuestion;
  assert(Object.keys(questions).length === 3, "one request carries intent + agent + complexity");
  assert(intentQ.type === "choice" && agentQ.type === "choice", "intent and agent are Choice questions");
  assert(
    Object.keys(intentQ.criteria).length === ROUTE_INTENTS.length,
    `every intent has a criterion (${Object.keys(intentQ.criteria).length}/${ROUTE_INTENTS.length})`
  );
  const missingCriteria = ROUTE_INTENTS.filter((i) => !(i in intentQ.criteria));
  assert(missingCriteria.length === 0, `no intent lacks a criterion (${missingCriteria.join(",") || "none"})`);
  const declaredAgents = [
    "saas-waste", "duplicate-payments", "vendor-overbilling", "policy-violations",
    "reconciliation", "anomaly-detection", "cashflow-risk",
  ];
  const missingAgents = declaredAgents.filter((a) => !(a in agentQ.criteria));
  assert(missingAgents.length === 0, `every detector is a choice option (missing: ${missingAgents.join(",") || "none"})`);
  assert("none" in agentQ.criteria, "agent question offers a 'none' escape hatch");
  const complexityQ = questions["complexity"];
  assert(
    complexityQ?.type === "score" && complexityQ.criteria.length === MAX_DETERMINISTIC_COMPLEXITY + 2,
    "complexity levels cover direct lookup through edge case"
  );

  // ---- interpret() edge cases ---------------------------------------------
  const interpreted = interpret(answersWith({}), 7);
  assert(interpreted.source === "jev" && interpreted.confidence === 0.9, "interpret maps a well-formed answer");
  assert(interpreted.agent === null, "'none' maps to a null agent");
  assert(interpret(answersWith({ complexity: undefined }), 0).complexity === 0, "missing complexity defaults to 0");
  const clamped = interpret(answersWith({ intent: { type: "choice", choice: "digest", confidence: 4, probabilities: {} } }), 0);
  assert(clamped.confidence === 1, "out-of-range confidence is clamped");
  let threw = false;
  try { interpret({}, 0); } catch { threw = true; }
  assert(threw, "interpret throws on a missing intent answer");

  // ---- detectAgentFromQuery still behaves (moved module) ------------------
  assert(detectAgentFromQuery("what about duplicates") === "duplicate-payments", "keyword agent detection intact");
  assert(detectAgentFromQuery("nothing relevant here") === null, "no keyword → null agent");

  // ---- Argument extraction ------------------------------------------------
  const { extractFindingRef, extractPathRef } = await import("../cli/commands/chat");
  assert(extractFindingRef("explain FINDING-ABC123") === "FINDING-ABC123", "extracts an explicit finding id");
  assert(extractFindingRef("3") === "3", "extracts a bare index");
  assert(extractFindingRef("what's the evidence for finding 3?") === "3", "extracts an indexed finding");
  assert(extractFindingRef("what's eating our budget?") === null, "no false-positive finding ref");
  assert(extractFindingRef("why is runway 3 months?") === null, "does not treat a stray number as a ref");
  assert(extractPathRef("load test-data/expenses.csv") === "test-data/expenses.csv", "extracts a path");
  assert(extractPathRef('ingest "my data/april.csv"') === "my data/april.csv", "extracts a quoted path");
  assert(extractPathRef("pull in subscriptions.xlsx") === "subscriptions.xlsx", "extracts a bare filename");
  assert(extractPathRef("how is it going") === null, "no false-positive path ref");

  // ---- Telemetry ----------------------------------------------------------
  resetTelemetry();
  beginTurn();
  assert(snapshot().llmCalls === 0, "a fresh turn starts at zero LLM calls");
  endTurn();
  assert(getLastTurn()?.llmCalls === 0, "deterministic turn records zero LLM calls");

  beginTurn();
  const rec = toRouteRecord(interpreted, true);
  recordRoute(rec);
  endTurn();
  assert(getLastTurn() !== null, "turn snapshot is retained for inspection");
  assert(getLastTurn()?.routeCalls === 1, "recorded route is counted in the turn");
  assert(getLastTurn()?.routeDispatched === 1, "dispatched route is counted separately");
  assert(typeof rec.confidence === "number" && rec.source === "jev", "toRouteRecord shapes a telemetry record");
  assert(rec.dispatched === true, "toRouteRecord carries the dispatch flag");

  // ---- Baseline report ----------------------------------------------------
  const freePct = Math.round((alreadyFree.length / cases.length) * 100);
  console.log("\n  --- Phase 0 baseline ---");
  console.log(`  labelled phrasings:        ${cases.length}`);
  console.log(`  already free (regex):      ${alreadyFree.length} (${freePct}%)`);
  console.log(`  reached the LLM loop:      ${needsRouter.length} (${100 - freePct}%)`);
  console.log(`  Jev-servable, no LLM:      ${newlyDispatched} (${Math.round((newlyDispatched / needsRouter.length) * 100)}% of fallthrough)`);
  console.log(`  legacy misroutes recorded: ${misroutes.length}`);
  console.log(`  LLM calls per turn:        0-1 when routed, up to 5 otherwise`);

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => { console.error("FAILED:", err); process.exit(1); });


