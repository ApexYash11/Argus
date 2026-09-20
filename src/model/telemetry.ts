/**
 * Per-turn instrumentation (Phase 0).
 *
 * The point of the Jev router is to collapse chat turns that currently cost up
 * to MAX_AGENT_ITERATIONS LLM round-trips into zero. You cannot claim that
 * without a baseline, so every turn records its LLM call count, routing
 * decision, and latency.
 *
 * Zero dependencies, no DB writes, no I/O unless ARGUS_TELEMETRY=1.
 */

export interface LlmCallRecord {
  provider: string;
  latencyMs: number;
  tokens?: number;
}

export interface RouteRecord {
  source: string;
  intent: string;
  agent: string | null;
  confidence: number;
  complexity: number;
  latencyMs: number;
  degraded: boolean;
  /** False when this decision actually replaced an LLM call. */
  dispatched: boolean;
}

export interface TurnSnapshot {
  llmCalls: number;
  llmLatencyMs: number;
  llmTokens: number;
  routeCalls: number;
  routeLatencyMs: number;
  routeDegraded: number;
  routeDispatched: number;
  turnLatencyMs: number;
  providers: string[];
  routes: RouteRecord[];
}

export function isTelemetryEnabled(): boolean {
  const v = (process.env.ARGUS_TELEMETRY ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

interface TurnState {
  startedAt: number;
  llm: LlmCallRecord[];
  routes: RouteRecord[];
}

let turn: TurnState | null = null;

/** Most recent completed turn, for tests and post-hoc inspection. */
let lastTurn: TurnSnapshot | null = null;

function emptyTurn(): TurnState {
  return { startedAt: performance.now(), llm: [], routes: [] };
}

export function beginTurn(): void {
  turn = emptyTurn();
}

export function recordLlmCall(rec: LlmCallRecord): void {
  if (!turn) turn = emptyTurn();
  turn.llm.push(rec);
}

export function recordRoute(rec: RouteRecord): void {
  if (!turn) turn = emptyTurn();
  turn.routes.push(rec);
}

export function snapshot(): TurnSnapshot {
  const t = turn ?? emptyTurn();
  return {
    llmCalls: t.llm.length,
    llmLatencyMs: Math.round(t.llm.reduce((s, c) => s + c.latencyMs, 0)),
    llmTokens: t.llm.reduce((s, c) => s + (c.tokens ?? 0), 0),
    routeCalls: t.routes.length,
    routeLatencyMs: Math.round(t.routes.reduce((s, r) => s + r.latencyMs, 0)),
    routeDegraded: t.routes.filter((r) => r.degraded).length,
    routeDispatched: t.routes.filter((r) => r.dispatched).length,
    turnLatencyMs: Math.round(performance.now() - t.startedAt),
    providers: [...new Set(t.llm.map((c) => c.provider))],
    routes: [...t.routes],
  };
}

/** Close the current turn, stash it, and return the snapshot. */
export function endTurn(): TurnSnapshot {
  const snap = snapshot();
  lastTurn = snap;
  turn = null;
  return snap;
}

export function getLastTurn(): TurnSnapshot | null {
  return lastTurn;
}

export function formatTurn(s: TurnSnapshot): string {
  const bits = [
    `llm_calls=${s.llmCalls}`,
    `llm_ms=${s.llmLatencyMs}`,
    `route_calls=${s.routeCalls}`,
    `route_ms=${s.routeLatencyMs}`,
    `dispatched=${s.routeDispatched}`,
    `degraded=${s.routeDegraded}`,
    `turn_ms=${s.turnLatencyMs}`,
  ];
  if (s.llmTokens > 0) bits.splice(2, 0, `tokens=${s.llmTokens}`);
  if (s.providers.length > 0) bits.push(`providers=${s.providers.join("+")}`);
  return bits.join(" ");
}

/** Emit one line per turn when ARGUS_TELEMETRY=1. Never throws. */
export function logTurn(s: TurnSnapshot): void {
  if (!isTelemetryEnabled()) return;
  try {
    const routes = s.routes
      .map((r) => `${r.source}:${r.intent}${r.agent ? `/${r.agent}` : ""}@${r.confidence.toFixed(2)}${r.degraded ? "!" : ""}`)
      .join(",");
    process.stderr.write(`[telemetry] ${formatTurn(s)}${routes ? ` routes=${routes}` : ""}\n`);
  } catch {
    // telemetry must never break a turn
  }
}

export function resetTelemetry(): void {
  turn = null;
  lastTurn = null;
}
