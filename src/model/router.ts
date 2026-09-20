/**
 * Intent routing for chat input.
 *
 * Chat input reaches the expensive path (`runAgent`, up to MAX_AGENT_ITERATIONS
 * full LLM calls) whenever it misses the slash-command / lexical fast paths in
 * chat.tsx. This module decides, cheaply, whether a turn can be served by an
 * existing zero-LLM handler instead.
 *
 * Two interchangeable implementations, selected by `pickRouter()` the same way
 * `pickProvider()` selects an LLM:
 *
 *   - `JevRouter`     — TypeSafe "System One" classifier. One HTTP request,
 *                       typed questions evaluated in parallel, returns intent +
 *                       complexity + confidence.
 *   - `LexicalRouter` — the pre-existing keyword/regex router. No network, no
 *                       key, fully deterministic.
 *
 * `LexicalRouter` is both the no-key default and the fail-open target: any
 * TypeSafe error/timeout degrades to it rather than breaking the turn.
 */
import type { AgentType } from "./types";
import type { RouteRecord } from "./telemetry";
import {
  choice,
  isTypesafeEnabled,
  score,
  systemOne,
  type Answer,
  type ChoiceAnswer,
  type Question,
  type ScoreAnswer,
  type SystemOneFn,
} from "../llm/typesafe";

/**
 * Map free text ("run anomaly detection") to a single agent. Null = run all.
 * Moved here from chat.tsx so the router does not import the CLI layer.
 */
export const AGENT_KEYWORDS: Array<{ agent: AgentType; words: string[] }> = [
  { agent: "anomaly-detection", words: ["anomaly", "anomalies", "spike", "outlier", "unusual"] },
  { agent: "duplicate-payments", words: ["duplicate", "duplicates", "double-paid", "double paid", "paid twice"] },
  { agent: "saas-waste", words: ["saas", "subscription", "subscriptions", "seat", "seats", "waste", "zombie", "unused"] },
  { agent: "vendor-overbilling", words: ["overbill", "overcharge", "contract", "vendor"] },
  { agent: "policy-violations", words: ["policy", "policies", "receipt", "per-diem", "per diem", "expense"] },
  { agent: "reconciliation", words: ["reconcil", "mismatch", "orphan", "invoice"] },
  { agent: "cashflow-risk", words: ["cash", "runway", "burn", "cashflow", "cash flow"] },
];

export function detectAgentFromQuery(lower: string): AgentType | null {
  for (const { agent, words } of AGENT_KEYWORDS) {
    if (words.some((w) => lower.includes(w))) return agent;
  }
  return null;
}

export type RouteIntent =
  | "list_findings"
  | "explain_finding"
  | "run_investigation"
  | "workspace_status"
  | "digest"
  | "ingest_file"
  | "analyze_open"
  | "smalltalk";

export const ROUTE_INTENTS: RouteIntent[] = [
  "list_findings",
  "explain_finding",
  "run_investigation",
  "workspace_status",
  "digest",
  "ingest_file",
  "analyze_open",
  "smalltalk",
];

/** Intents that map onto a handler which needs no LLM call at all. */
export const DETERMINISTIC_INTENTS: RouteIntent[] = [
  "list_findings",
  "explain_finding",
  "run_investigation",
  "workspace_status",
  "digest",
  "ingest_file",
];

/** Below this, TypeSafe's own guidance is "do not act" — fall back instead. */
export const MIN_ROUTE_CONFIDENCE = 0.5;

/** Score levels are 0/1/2; only 0 (lookup) and 1 (some judgment) are safe to automate. */
export const MAX_DETERMINISTIC_COMPLEXITY = 1;

export interface RouteDecision {
  intent: RouteIntent;
  /** Detector hint. Null means "no specific agent". */
  agent: AgentType | null;
  /** 0 = direct lookup, 1 = some judgment, 2 = edge case / careful reasoning. */
  complexity: number;
  /** Confidence in `intent` (0–1). Lexical matches are treated as certain. */
  confidence: number;
  source: "lexical" | "jev";
  /** True when Jev failed and the lexical router answered instead. */
  degraded: boolean;
  reason: string;
  latencyMs: number;
}

export interface IntentRouter {
  readonly name: "lexical" | "jev";
  route(input: string, signal?: AbortSignal): Promise<RouteDecision>;
}

/**
 * The single gate that lets a decision bypass the LLM agent loop.
 *
 * `source === "jev"` is deliberate: it makes the drift between "no API key" and
 * "yesterday's behaviour" exactly zero. With no TYPESAFE_API_KEY the router is
 * lexical, this returns false, and every turn takes the original path.
 */
export function shouldDispatchDeterministically(d: RouteDecision): boolean {
  return (
    d.source === "jev" &&
    DETERMINISTIC_INTENTS.includes(d.intent) &&
    d.confidence >= MIN_ROUTE_CONFIDENCE &&
    d.complexity <= MAX_DETERMINISTIC_COMPLEXITY
  );
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function normalize(input: string): string {
  return input.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Deterministic router: the pre-existing chat.tsx behaviour, lifted verbatim so
 * it can be reused as the fail-open target. No network, no key, no state.
 */
export class LexicalRouter implements IntentRouter {
  readonly name = "lexical" as const;

  async route(input: string, _signal?: AbortSignal): Promise<RouteDecision> {
    const started = performance.now();
    const lower = normalize(input);
    const agent = detectAgentFromQuery(lower);

    let intent: RouteIntent = "analyze_open";
    let reason = "no lexical match — deferring to the agent loop";

    if (/^(investigate|check|run|scan)\b/.test(lower)) {
      intent = "run_investigation";
      reason = "lexical: investigate prefix";
    } else if (/^(findings|show|list|what did you find)\b/.test(lower)) {
      intent = "list_findings";
      reason = "lexical: findings prefix";
    } else if (/^explain\b/.test(lower)) {
      intent = "explain_finding";
      reason = "lexical: explain prefix";
    } else if (/^(ingest|import|load)\b/.test(lower)) {
      intent = "ingest_file";
      reason = "lexical: ingest prefix";
    } else if (/^(status|health|coverage)\b/.test(lower)) {
      intent = "workspace_status";
      reason = "lexical: status prefix";
    } else if (/^(digest|summary|summarize)\b/.test(lower)) {
      intent = "digest";
      reason = "lexical: digest prefix";
    }

    const resolved = intent !== "analyze_open";
    return {
      intent,
      agent,
      complexity: resolved ? 0 : 2,
      // A regex hit is certain; "no match" reports zero confidence so the
      // dispatch gate can never mistake it for an answer.
      confidence: resolved ? 1 : 0,
      source: "lexical",
      degraded: false,
      reason,
      latencyMs: Math.round(performance.now() - started),
    };
  }
}

const AGENT_CRITERIA: Record<string, string> = {
  none: "No specific detector is implied, or the request is general",
  "saas-waste": "Unused seats, zombie tools, overlapping or duplicate subscriptions",
  "duplicate-payments": "The same vendor paid twice, or a double-charged amount",
  "vendor-overbilling": "A vendor charging more than the contracted or expected price",
  "policy-violations": "Expense policy breaches: missing receipts, per-diem or category limits",
  reconciliation: "Invoice-versus-payment mismatches or orphaned records",
  "anomaly-detection": "Statistical outliers, spikes, or unusual amounts for a vendor",
  "cashflow-risk": "Runway, burn rate, or upcoming committed expenses",
};

export function buildQuestions(): Record<string, Question> {
  return {
    intent: choice("What is the user asking the assistant to do right now?", {
      list_findings: "Show the findings that have already been flagged",
      explain_finding: "Explain, justify, or dig into one specific existing finding",
      run_investigation: "Run the detection agents now to look for new problems",
      workspace_status: "Report workspace health, data coverage, or what data is loaded",
      digest: "Produce a written summary for a period of time",
      ingest_file: "Load new data from a file or folder",
      analyze_open: "Needs reasoning, synthesis, or a judgment call across the data",
      smalltalk: "A greeting, thanks, or something unrelated to the financial data",
    }),
    agent: choice("Which detector, if any, does this request refer to?", AGENT_CRITERIA),
    complexity: score("How much judgment is required to answer this correctly", [
      "A direct lookup or a standard procedure",
      "Requires some judgment or a multi-step process",
      "An unusual situation, edge case, or careful reasoning",
    ]),
  };
}

export interface JevRouterOptions {
  /** Injected transport — tests pass a fake, production uses `systemOne`. */
  systemOne?: SystemOneFn;
  /** Router used when TypeSafe errors or times out. Defaults to `LexicalRouter`. */
  fallback?: IntentRouter;
  cacheLimit?: number;
}

const DEFAULT_CACHE_LIMIT = 200;

/**
 * TypeSafe-backed router. One request carries all three questions and they are
 * evaluated in parallel, so the extra questions are close to free.
 *
 * Never throws: any failure degrades to `fallback` with `degraded: true` so the
 * caller silently continues on the original LLM path.
 */
export class JevRouter implements IntentRouter {
  readonly name = "jev" as const;
  private readonly call: SystemOneFn;
  private readonly fallback: IntentRouter;
  private readonly cacheLimit: number;
  /** Bounded cache: repeated questions cost zero. Insertion-ordered, FIFO-evicted. */
  private readonly cache = new Map<string, RouteDecision>();

  constructor(opts: JevRouterOptions = {}) {
    this.call = opts.systemOne ?? systemOne;
    this.fallback = opts.fallback ?? new LexicalRouter();
    this.cacheLimit = opts.cacheLimit ?? DEFAULT_CACHE_LIMIT;
  }

  async route(input: string, signal?: AbortSignal): Promise<RouteDecision> {
    const key = normalize(input);
    const cached = this.cache.get(key);
    if (cached) {
      return { ...cached, latencyMs: 0, reason: `${cached.reason} (cached)` };
    }

    const started = performance.now();
    try {
      const res = await this.call({
        state: input.trim(),
        questions: buildQuestions(),
        signal,
      });
      const decision = interpret(res.answers, Math.round(performance.now() - started));
      this.remember(key, decision);
      return decision;
    } catch (err: any) {
      const fb = await this.fallback.route(input, signal);
      return {
        ...fb,
        degraded: true,
        latencyMs: Math.round(performance.now() - started),
        reason: `jev unavailable (${err?.message ?? err}) — ${fb.reason}`,
      };
    }
  }

  private remember(key: string, decision: RouteDecision): void {
    if (this.cacheLimit <= 0) return;
    if (this.cache.size >= this.cacheLimit) {
      const oldest = this.cache.keys().next();
      if (!oldest.done) this.cache.delete(oldest.value);
    }
    this.cache.set(key, decision);
  }
}

/**
 * Translate answers into a decision. Throws on anything unexpected (missing or
 * unknown options) so the caller falls back rather than acting on a guess.
 */
export function interpret(answers: Record<string, Answer>, latencyMs: number): RouteDecision {
  const intentAnswer = answers["intent"] as ChoiceAnswer | undefined;
  if (!intentAnswer || intentAnswer.type !== "choice") {
    throw new Error("missing choice answer for intent");
  }

  const rawIntent = String(intentAnswer.choice ?? "");
  if (!ROUTE_INTENTS.includes(rawIntent as RouteIntent)) {
    throw new Error(`unexpected intent "${rawIntent}"`);
  }
  const intent = rawIntent as RouteIntent;

  const complexityAnswer = answers["complexity"] as ScoreAnswer | undefined;
  const complexity = typeof complexityAnswer?.score === "number" ? complexityAnswer.score : 0;

  const agentAnswer = answers["agent"] as ChoiceAnswer | undefined;
  const rawAgent = String(agentAnswer?.choice ?? "none");
  const agent = AGENT_KEYWORDS.some((k) => k.agent === rawAgent) ? (rawAgent as AgentType) : null;

  const confidence = clamp01(intentAnswer.confidence ?? 0);

  return {
    intent,
    agent,
    complexity,
    confidence,
    source: "jev",
    degraded: false,
    reason: `jev: intent=${intent} confidence=${confidence.toFixed(2)} complexity=${complexity}`,
    latencyMs,
  };
}

/** Mirrors `pickProvider()` in model/llm.ts. */
export function pickRouter(): IntentRouter {
  return isTypesafeEnabled() ? new JevRouter() : new LexicalRouter();
}

/** Convenience: pick and route in one call. */
export async function routeIntent(input: string, signal?: AbortSignal): Promise<RouteDecision> {
  return pickRouter().route(input, signal);
}

/** Shape a decision for the telemetry ledger. */
export function toRouteRecord(decision: RouteDecision, dispatched: boolean): RouteRecord {
  return {
    source: decision.source,
    intent: decision.intent,
    agent: decision.agent,
    confidence: decision.confidence,
    complexity: decision.complexity,
    latencyMs: decision.latencyMs,
    degraded: decision.degraded,
    dispatched,
  };
}
