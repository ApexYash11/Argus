# Jev Intent Routing (Phases 0–3)

Status: **implemented, flag-gated, off by default.** No Jev API key is present in
this repo, so the measured accuracy of a real classifier is still unknown. What
*is* proven is the plumbing, the fail-open behaviour, and the zero-drift gate.

## Why

`argus chat` already had fast paths — slash commands and the keyword/regex ladder
in `chat.tsx` — that answer common questions with **zero LLM calls**. Anything
outside them fell through to `runAgent()`, which runs up to
`MAX_AGENT_ITERATIONS` (5) full LLM round-trips, each re-sending the entire
history flattened into one string (`model/llm.ts`).

The gap was never the loop. It was that the fast paths only recognised a handful
of literal phrasings.

### Measured baseline (`test-data/routing-fixture.json`, 51 phrasings)

| | count | share |
|---|---|---|
| Already free via slash/regex | 14 | 27% |
| Reached the LLM loop | 37 | 73% |
| **Servable without an LLM call once routed** | **30** | **81% of fallthrough** |
| Legacy misroutes recorded | 3 | — |

So ~81% of today's expensive turns are not reasoning problems. They are lookups
the incumbent regex simply doesn't recognise.

## Architecture

The router is consulted **only on the fallthrough** — the exact set of turns that
would otherwise cost up to 5 LLM calls.

```
input → slash commands / lexical ladder        (unchanged, free)
          ├── HIT  → existing handler          (untouched — zero regression)
          └── MISS → routeIntent()
                       ├── dispatchable → existing handler, 0 LLM calls
                       └── otherwise    → runAgent() (unchanged ≤5-call loop)
```

### The zero-drift gate

`shouldDispatchDeterministically()` in `src/model/router.ts` requires
`source === "jev"`. Consequences, all covered by tests:

- **No `TYPESAFE_API_KEY`** → `LexicalRouter` answers, the gate is false, and every
  turn behaves exactly as before.
- **TypeSafe unreachable / 401 / timeout / malformed / unknown option** → the
  decision is marked `degraded: true` with `source: "lexical"`, the gate is false,
  and the agent loop runs. `chat-routing.ts` asserts the event sequence is
  *identical* to the no-key case.
- **Low confidence (`< 0.5`)** or **edge-case complexity (`score > 1`)** → not
  dispatched. Thresholds follow TypeSafe's "don't act when unsure" guidance.
- **Confident intent but unrecoverable argument** (e.g. `ingest_file` with no path
  in the text) → falls through to the agent loop and says so, rather than guessing.

## Files

| File | Role |
|---|---|
| `src/llm/typesafe.ts` | Hand-rolled `fetch` client (house style — no SDK, no new dependency). `choice`/`score`/`noul` builders, timeout, `TYPESAFE_MODEL` pin. |
| `src/model/router.ts` | `LexicalRouter`, `JevRouter`, `interpret()`, `pickRouter()`, the dispatch gate, `detectAgentFromQuery` (moved here to avoid a CLI-layer cycle), and the two argument extractors. |
| `src/model/telemetry.ts` | Per-turn ledger: LLM calls, routing decisions, latency. Print with `ARGUS_TELEMETRY=1`. |
| `src/cli/commands/chat.tsx` | Extracted deterministic handlers (`emitFindings`, `emitExplain`, `emitWorkspaceStatus`, `emitDigest`, `emitIngest`), telemetry wrapper, router dispatch switch. |
| `src/__tests__/router.ts` | 107 assertions: fallback contract, fail-open matrix, caching, gate boundaries, criteria drift guards. |
| `src/__tests__/chat-routing.ts` | 42 assertions: end-to-end dispatch against a mocked transport, plus the no-drift guarantee. |
| `test-data/routing-fixture.json` | Labelled corpus. Also the regression baseline. |

## One request, three questions

`buildQuestions()` sends intent + detector + complexity together; TypeSafe
evaluates them in parallel, so the extra questions are nearly free.

| Question | Type | Options |
|---|---|---|
| `intent` | Choice | 8 (list, explain, investigate, status, digest, ingest, analyze, smalltalk) |
| `agent` | Choice | `none` + the 7 detectors |
| `complexity` | Score | 3 levels (lookup → judgment → edge case) |

A test asserts the option sets cannot drift from `ROUTE_INTENTS` or the detector
list.

## Enabling

```bash
TYPESAFE_API_KEY=...      # https://console.typesafe.ai/keys
# TYPESAFE_MODEL=jev-latest
ARGUS_TELEMETRY=1         # optional: one line per turn to stderr
```

## Known limitations

1. **Legacy misroutes are not fixed.** `^(findings|show|list|…)` matches any input
   starting with "show", so *"show me the duplicate payments"* lists findings
   instead of running the duplicate detector. Because the fast path wins first,
   the router never sees these — the fixture records 3 of them with
   `knownMisroute: true`. Fixing them requires routing *all* input through the
   classifier, not just the fallthrough, which trades the zero-regression property
   for correctness on those phrasings. Deliberately deferred.
2. **Real-model accuracy is unmeasured.** The tests use a perfect stub, which
   validates plumbing only. Run the fixture against a real key before trusting the
   routing.
3. **Cost/latency of Jev is unverified here.** The "far cheaper and faster than an
   LLM" claim is the vendor's. Measure it on this workload.
4. **`smalltalk` is classified but not routed** —
   `shouldDispatchDeterministically` rejects it, so greetings still reach the agent
   loop. Cheap to fix later.
5. **No persistent route cache.** `JevRouter` caches in memory for its lifetime,
   but `pickRouter()` constructs a fresh router per turn, so the cache only helps
   within a turn. Persisting into the existing `schema_cache`-style table is a
   straightforward follow-up.
6. A **pre-existing** failure in `src/__tests__/e2e-pipeline.ts` is unrelated to
   this work: it asserts a fresh workspace has 0 records, but `initWorkspace` is
   idempotent and does not wipe an existing `.audit/`. It passes 14/14 against a
   clean workspace.

## Explicitly out of scope (and why)

- **`engine/activation.ts`** — every gate is a local `bun:sqlite` `COUNT(*)` /
   `julianday` query (sub-millisecond). Replacing that with a network call would be
   a pessimization, not an optimization.
- **The 7 detectors** — exact, reproducible, microsecond arithmetic. This is the
   auditability moat; a classifier here would destroy it.
- **Prose generation** (`composeSummary`, `generateRecommendation`) — Jev does not
   generate text.

Jev is a *quality/safety* tool everywhere except the chat fallthrough, where it is
a genuine cost/speed win.

## Next phases

- **Phase 4** — AutoMode guardrail: risk-scaled confirmation before write-capable
  tools (`run_investigation`, `ingest`, `feedback`). Today they auto-approve.
- **Phase 5** — the same middleware shape inside `createAgent`, if LangGraph is
  adopted (see `docs/prod-agentic-audit.md`).
- **Phase 6** — Jev `Score` inputs feeding `nodes/score-confidence.ts`, replacing
  hand-tuned `PENALTY_MAP` constants. Quality, not speed — and it moves confidence
  numbers, so it needs the `expected-findings.json` regression gate first.

## Verification

```bash
bun src/__tests__/router.ts        # 107 passed
bun src/__tests__/chat-routing.ts  # 42 passed
```

