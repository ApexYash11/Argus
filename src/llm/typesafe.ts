/**
 * TypeSafe AI (Jev) client — hand-rolled fetch, matching the house style of
 * groq.ts / openrouter.ts (no vendor SDK, no extra dependencies).
 *
 * Jev is a "System One" model: it does not generate text. It evaluates typed
 * questions against a `state` and returns structured answers with calibrated
 * probabilities and confidence. All questions in one request are evaluated in
 * parallel, so adding questions barely changes latency.
 *
 * Docs: https://docs.typesafe.ai
 */

export interface ChoiceQuestion {
  type: "choice";
  instructions: string;
  criteria: Record<string, string>;
}

export interface ScoreQuestion {
  type: "score";
  instructions: string;
  criteria: string[];
}

export interface NoulQuestion {
  type: "noul";
  instructions: string;
}

export type Question = ChoiceQuestion | ScoreQuestion | NoulQuestion;

/** Pick one option from a closed set. */
export interface ChoiceAnswer {
  type: "choice";
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
}

/** Rate the state against ordered levels. `score` indexes into the criteria. */
export interface ScoreAnswer {
  type: "score";
  score: number;
  confidence: number;
  legend?: Record<string, string>;
  probabilities?: Record<string, number>;
}

/** Probability that a yes/no statement is true (0–1). */
export interface NoulAnswer {
  type: "noul";
  noul: number;
}

export type Answer = ChoiceAnswer | ScoreAnswer | NoulAnswer;

export interface SystemOneResponse {
  model: string;
  answers: Record<string, Answer>;
  usage?: { input_tokens: number; output_tokens: number };
}

export interface SystemOneArgs {
  state: string;
  questions: Record<string, Question>;
  signal?: AbortSignal;
}

/** Injectable seam so routers/tests can swap the transport without a network. */
export type SystemOneFn = (args: SystemOneArgs) => Promise<SystemOneResponse>;

export const TYPESAFE_ENDPOINT = "https://api.typesafe.ai/v1/systemone";

/**
 * Deliberately short: the router sits on the critical path in front of the LLM
 * agent loop, so a stalled classifier must fail fast and let the caller fall
 * back to deterministic routing.
 */
export const TYPESAFE_TIMEOUT_MS = 8_000;

export function choice(instructions: string, criteria: Record<string, string>): ChoiceQuestion {
  return { type: "choice", instructions, criteria };
}

export function score(instructions: string, criteria: string[]): ScoreQuestion {
  return { type: "score", instructions, criteria };
}

export function noul(instructions: string): NoulQuestion {
  return { type: "noul", instructions };
}

/** Pin via TYPESAFE_MODEL; `jev-latest` tracks the current release. */
export function resolveTypesafeModel(): string {
  const m = (process.env.TYPESAFE_MODEL ?? "").trim();
  return m.length > 0 ? m : "jev-latest";
}

export function isTypesafeEnabled(): boolean {
  return ((process.env.TYPESAFE_API_KEY ?? "").trim()).length > 0;
}

function timeoutSignal(ms: number): { signal: AbortSignal; clear: () => void } {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return { signal: ctrl.signal, clear: () => clearTimeout(timer) };
}

function combineSignals(...signals: (AbortSignal | undefined)[]): { signal: AbortSignal; cleanup: () => void } {
  const ctrl = new AbortController();
  const cleanups: (() => void)[] = [];
  for (const sig of signals) {
    if (!sig) continue;
    if (sig.aborted) { ctrl.abort(sig.reason); break; }
    const onAbort = () => ctrl.abort(sig.reason);
    sig.addEventListener("abort", onAbort);
    cleanups.push(() => sig.removeEventListener("abort", onAbort));
  }
  return {
    signal: ctrl.signal,
    cleanup: () => { for (const fn of cleanups) fn(); },
  };
}

/**
 * Evaluate questions against a state.
 * Throws on missing key / non-200 — callers on the routing path must catch and
 * degrade rather than propagate.
 */
export async function systemOne(
  args: SystemOneArgs,
  timeoutMs: number = TYPESAFE_TIMEOUT_MS
): Promise<SystemOneResponse> {
  const apiKey = (process.env.TYPESAFE_API_KEY ?? "").trim();
  if (!apiKey) {
    throw new Error("TYPESAFE_API_KEY not set in .env");
  }

  const timeout = timeoutSignal(timeoutMs);
  const combined = combineSignals(args.signal, timeout.signal);

  try {
    const res = await fetch(TYPESAFE_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      signal: combined.signal,
      body: JSON.stringify({
        model: resolveTypesafeModel(),
        state: args.state,
        questions: args.questions,
      }),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`TypeSafe API error (${res.status}): ${text.slice(0, 300)}`);
    }

    const data = (await res.json()) as {
      model?: unknown;
      answers?: Record<string, Answer>;
      usage?: { input_tokens: number; output_tokens: number };
    };
    const answers = data.answers;
    if (!answers || typeof answers !== "object") {
      throw new Error("TypeSafe response missing answers");
    }

    return {
      model: typeof data.model === "string" ? data.model : resolveTypesafeModel(),
      answers,
      usage: data.usage,
    };
  } finally {
    timeout.clear();
    combined.cleanup();
  }
}
