# chaff — cache-aware context pruning for AI coding agents

Design document, 2026-12-02. Author: Tozix. Status: approved for v0.1.

## Intent and the why

Coding agents re-send the whole conversation on every step. Measured on a real
OpenCode session: 158 messages, ~76% of the model-visible history is tool output,
mostly file reads from many steps ago. Every new step pays for that dead weight —
in tokens, in latency, and in the provider's prompt cache reads.

`chaff` shrinks the outgoing request by replacing stale tool output with short,
deterministic stubs. It never touches persisted history: only the request in
flight is rewritten.

Why this exists as a public project: existing pruners (DCP and its forks, ACP,
harness-kit) shrink context by editing the message prefix, which can invalidate
the provider prompt cache and make the next request *more* expensive than doing
nothing. `chaff` is the pruner that does the economics:

- **Deterministic replay.** Every stub is memoised by position and content
  fingerprint and replayed byte for byte on the following steps, so the cached
  prefix stays identical between rewrites.
- **Rewrite guard.** A rewrite is one cache miss on everything left verbatim.
  The rewrite only happens when the cache reads the new stubs save over the next
  `reuseSteps` steps exceed that miss:
  `saving × cacheReadPrice × (1 + reuseSteps) ≥ rest × (1 − cacheReadPrice)`.
- **Odd-view detection.** Compaction, revert, branches, and retries produce a
  history the stubs no longer match. One disagreeing view is replayed only; a
  second, growing view means the history really changed and the memo resets.

That combination is the differentiator and the pitch.

## Goals

1. Publish `chaff` as an MIT-licensed npm package and GitHub repo
   (`Tozix/chaff`) that an OpenCode user installs in one line.
2. Beat the alternatives on cost, not just on context size: never make a request
   more expensive than it would have been unpruned.
3. Ship a harness-independent core so adapters for other harnesses (zcode,
   Codex, Claude Code) are additive, not a rewrite.
4. Be contributable: tests for every branch of the logic, a documented option
   table, and a roadmap that names what is left to build.

## Non-goals (v0.1)

- HTTP proxy adapter for non-OpenCode harnesses. Roadmap, not v0.1.
- Model-driven compression tools ("let the model decide").
- Compaction/summarisation of history.
- TUI, dashboards, telemetry, any network calls.
- Supporting the OpenCode v1 plugin API.

## Anti-goals

- Silent behaviour that raises a user's bill.
- Mutating `opencode.db` or the persisted message history.
- Requiring API keys, accounts, or a server process in v0.1.
- Publishing without tests.

## Constraints

- Runtime: Node 24+ / Bun (OpenCode host). No runtime dependencies.
- Language: TypeScript, ESM only.
- Tests: `node:test` (built in) — no test framework dependency.
- Build: `tsc` (dev dependency only).
- Licence: MIT.
- Backwards compatible options: keep the current option names and defaults
  (`keepSteps`, `coldAfterSteps`, `coldLines`, `minChars`, `headLines`,
  `tailLines`, `batchSteps`, `pruneReasoning`, `cacheReadPrice`, `reuseSteps`,
  `minSteps`, `enabled`, `debug`, `agents`) so the author's own config migrates
  by changing one package name.

## Approaches considered

**A. Publish the OpenCode plugin as is.** Fast, but the logic is welded to a
`Plugin.define` closure; no tests without a host, and other harnesses would need
a rewrite. Rejected.

**B. Core plus adapters, ship the OpenCode adapter first.** `src/core.ts` holds
all logic as a pure factory over a message array; `src/adapters/opencode.ts` is a
thin wrapper registering the hook. The future proxy adapter reuses the same
core. Chosen.

**C. Core plus a zoo of harness-native adapters.** Other harnesses have no
request-rewrite hook (zcode/Claude Code hooks are event-based, Codex has none),
so native adapters would collapse into the same proxy anyway. Rejected.

## Design

### Repository layout

```
chaff/
├─ src/
│  ├─ core.ts                 # createPruner(): all logic, no harness imports
│  ├─ adapters/opencode.ts    # Plugin.define wrapper, option wiring, logging
│  └─ index.ts                # default export: the OpenCode plugin
├─ test/core.test.ts          # node:test coverage of every branch
├─ docs/
│  ├─ how-it-works.md         # guard math and cache economics
│  └─ roadmap.md              # proxy adapter plan
├─ .github/workflows/ci.yml   # typecheck + tests on Node 24
├─ README.md                  # pitch, numbers, install, option table
├─ CONTRIBUTING.md
├─ CHANGELOG.md
├─ LICENSE
├─ package.json
└─ tsconfig.json
```

### Core API

```ts
export type Part = Record<string, unknown>
export type Message = { role: string; content?: Part[] }
export type PruneEvent = { agent?: string; sessionID?: string; messages: Message[] }

export interface PruneOptions { /* the option table above */ }

export type PruneAction = "rewrite" | "replay" | "skip" | "ignored"
export interface PruneResult {
  action: PruneAction
  before: number          // unpruned message-array size in chars
  after: number           // size actually sent, in chars
  pruned: number          // parts stubbed on this request
  cold: number            // of those, cold stubs
  saved: number           // before - after, chars
}

export function createPruner(
  options?: PruneOptions,
  log?: (line: string) => void,
): {
  prune(event: PruneEvent): PruneResult   // mutates event.messages in place
  totals(): { saved: number; rewrites: number; replays: number }
}
```

`prune` mutates in place because the OpenCode hook contract expects that; the
return value is for logging, tests, and future adapters. Per-session state
(memo, stub end, odd-view strikes) lives inside the pruner instance, keyed by
`sessionID`, exactly as today.

The adapter keeps `ctx.session.hook("context", …)` as the only host call, and
maps `options.debug` to a file log (`chaff.log` under `os.tmpdir()`).

### Behaviour (unchanged from the current implementation)

1. Keep the last `keepSteps` assistant steps verbatim.
2. Older tool results larger than `minChars` become head+tail stubs
   (`headLines`/`tailLines`, clipped lines, hard cap 1200 chars); results older
   than `coldAfterSteps` collapse to a header plus `coldLines` lines.
3. Skip any stub that is not a real saving (stub longer than 60% of the text).
4. Drop reasoning blocks of settled steps; elide `write`/`edit`/`apply_patch`/
   `subagent` payloads once the call is old.
5. Replay memoised stubs byte for byte between rewrites.
6. Rewrite no more often than every `batchSteps` frozen steps, never before
   `minSteps` assistant steps, and only when the guard says it pays.
7. On an intact-history check failure: first disagreement replays only; a second,
   longer view with the same head resets the memo; a repeated identical view is a
   retry and is ignored.

### Test plan (`node:test`, no deps)

| Case | Assertion |
|---|---|
| stub building | head/tail lines kept, omitted count right, line clip, 1200-char cap |
| cold stub | header + `coldLines`, 500-char cap |
| real saving only | a stub over 60% of the original is skipped |
| `minChars` | smaller results untouched |
| warm window | `keepSteps` newest assistant steps verbatim |
| replay determinism | second call produces byte-identical messages |
| guard skip | small saving / large rest → `skip`, nothing sent, no memo growth |
| guard accept | large saving → `rewrite`, `after < before` |
| `minSteps` | no rewrite before the threshold |
| `batchSteps` | no second rewrite inside the batch window |
| odd view | first odd → `replay`; growing second → reset; same retry → ignored |
| reasoning prune | reasoning parts removed only in rewrites |
| input elide | `write`/`edit` payloads stubbed once old |
| agent filter | non-listed agent untouched, `action: "ignored"` |

### Publishing

- npm name `chaff` (verified free), package `chaff`, version `0.1.0`.
- Repo `github.com/Tozix/chaff`, MIT, default branch `main`.
- Install: `npm i -D chaff` then `"plugins": ["chaff"]` in `opencode.json`,
  or `"plugins": [{ "package": "chaff", "options": { … } }]` with options.
- CI: Node 24, `npm ci && npm run typecheck && npm test` on push and PR.
- README carries the real measurements from the authoring session
  (−86% on a general worker request, −54% on an orchestrator request, chars) and
  states plainly that sizes are chars, not tokens.
- Conventional commits, `CHANGELOG.md` kept by hand, semver.

## Left to the builder

- Exact wording of README and `docs/how-it-works.md`.
- Test fixture shapes for tool results (must match OpenCode's runtime shapes:
  `{ type: "tool-result", name, result: { value } }`).
- Whether `index.ts` re-exports core types for adapters (preferred).
- CI matrix beyond Node 24 (add Bun later if contributors ask).
- Everything in `docs/roadmap.md`: the proxy adapter, Anthropic
  `/v1/messages` and OpenAI `/v1/chat/completions` + `/v1/responses` support,
  and the `chaff serve` CLI.

## Decisions after builder check

Four gaps the builder could not settle alone. Settled here; the plan argues from
these.

**1. Guard scope is the message array only — on purpose.** The guard prices the
cache miss a rewrite causes. Provider prompt caches are prefix caches: a change
at message position *i* keeps the cached prefix up to *i* and misses from there
on. `system` and `tools` sit before `messages`, so they stay cached no matter how
the message array is rewritten. Including them in `rest` would overstate the miss
and make the guard refuse rewrites that pay. Therefore `PruneEvent` carries
`messages` only, and `before`/`rest` are measured over `messages`. This is
documented in `docs/how-it-works.md` so contributors do not "fix" it.

**2. `PruneAction` semantics.** One action per call, mutually exclusive:

| action | when | `before`/`after`/`saved`/`pruned`/`cold` |
|---|---|---|
| `rewrite` | gates passed, guard agreed, new stubs planned and applied | all measured on messages |
| `skip` | gates passed, guard refused; plans dropped, previous stubs re-sent | measured; `pruned` = parts re-sent |
| `replay` | a gate (young session, batch window, first odd view) refused to even evaluate a rewrite | measured; `pruned` = parts re-sent |
| `ignored` | agent not in `agents` | `before = after`, `saved = 0`, `pruned = 0` |

`totals()` returns `{ saved, rewrites, replays, skips }` where `saved` is the
cumulative sum of per-request `saved` (chars not re-sent, not money) and the three
counters count calls that returned that action.

**3. `CONTEXT_PRUNE_OPTS` env switch is dropped from v0.1.** It was an experiment
switch for the author. Public options come from `opencode.json` `options` only.
Removes ~40 lines and their tests; noted in `CHANGELOG.md` as not carried over.

**4. Tests run on TypeScript directly.** Node 24 strips types natively, so
`npm test` is `node --test test/*.test.ts` with no build step; `tsconfig.json`
uses `noEmit: true` and `npm run typecheck` is `tsc --noEmit`. CI runs typecheck
then tests. The published package ships `src/**.ts` as OpenCode documents for
plugins.
