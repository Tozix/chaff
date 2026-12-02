# How chaff works

`chaff` rewrites the outgoing message array of a request before it leaves the
process. It does not summarise, compact, or persist anything — it swaps stale
tool output for short stubs and replays those stubs identically until the next
rewrite. This document explains the model behind those decisions, so
contributors do not accidentally "fix" the parts that are deliberate.

## The prefix cache model

Provider prompt caches are **prefix caches**. They match the request from the
start and stop at the first byte that differs. If a change lands at message
position *i*, the cached prefix up to *i* stays valid and everything from *i*
onward misses — the provider re-bills the whole tail at full input price.

So a rewrite has two effects:

- It **saves** the characters of the stubbed text on this and every following
  request until the next rewrite.
- It **costs** one cache miss on every character left verbatim *after the first
  change*.

`chaff` only rewrites when the future savings outweigh that one miss.

## Why `system` and `tools` are excluded from the guard

`system` and `tools` sit **before** `messages` in the request. A prefix cache
keeps them valid no matter how the message array is rewritten, because the
change always starts inside `messages`, never before it. If the guard counted
`system` and `tools` in the "left verbatim" side, it would overstate the miss
and refuse rewrites that actually pay.

Therefore:

- `PruneEvent` carries `messages` only.
- `before` / `after` / `rest` / `saving` are all measured over the message array.
- This is intentional. Do not include `system`/`tools` in the guard; a
  contributor who does will fail the guard tests.

## The rewrite guard

A rewrite is accepted only when:

```
saving × cacheReadPrice × (1 + reuseSteps) ≥ rest × (1 − cacheReadPrice)
```

- `saving` — characters removed by the planned stubs.
- `rest` — characters left verbatim after the first change (the miss tail).
- `cacheReadPrice` — cache-read price as a fraction of the input price.
- `reuseSteps` — how many following steps the rewrite is assumed to pay off over.

The left side is what the cache reads of the new stubs save over `reuseSteps`
steps plus this one. The right side is the cost of a single cache miss on
everything left verbatim at `(1 − cacheReadPrice)` of input price.

### Worked example

With the defaults `cacheReadPrice = 0.2` and `reuseSteps = 16`:

```
left  = saving × 0.2 × 17 = 3.4 × saving
right = rest   × 0.8
```

So a rewrite pays when `3.4 × saving ≥ 0.8 × rest`, i.e. `saving ≥ 0.235 × rest`.

- `rest = 100 000` chars, `saving = 30 000` chars → left `102 000`,
  right `80 000` → rewrite.
- `rest = 100 000` chars, `saving = 10 000` chars → left `34 000`,
  right `80 000` → **skip**; nothing is sent that was not already sent.

The guard runs on the planned stubs before anything is applied. If it refuses,
the plan is dropped and the previous stubs (if any) are re-sent unchanged.

## Deterministic replay

A stub is a pure function of its position and the content it replaces. `chaff`
memoises each stub's text and a fingerprint of what it replaced. On the next
request, if the memoised content still matches, the stub is replayed **byte for
byte** — same text, same ordering, same line clipping. Nothing is recomputed
from a moving clock, a counter, or random state.

That is what keeps the cached prefix stable between rewrites: re-sending the
identical stub prefix produces the same bytes, so the cache stays warm rather
than being invalidated on every step.

## Odd views

Compaction, revert, branches, and retries can produce a history the memo no
longer matches. `chaff` checks that a memoised position still holds the content
it stubbed. When it does not, that is an *odd view*:

| Situation | What chaff does |
|---|---|
| First disagreement — a memoised result's content changed | Replay only. Count one strike; do not rewrite yet. |
| Second view, growing, **same head** | The history really changed: reset the memo. The next prune plans fresh stubs. |
| Same view seen again (a retry) | Ignored — a repeated identical view is a retry, not a second strike. |

The "head" is the first message's role and size (`role:size`). A second view
that grew but kept the same head is treated as a real history change; an
identical repeat is treated as noise.

## Session state

All memo and odd-view state lives under a `sessionID`. The pruner keeps at most
64 sessions, evicting the least recently used one when a 65th appears, so a
long-lived process does not leak per-session state forever. A call with no
`sessionID` (absent, `undefined`, or empty) is `ignored` before any state is
touched: an empty key would mix every session into one bucket and hand one
session another's stubs. Because OpenCode always sends a stable `sessionID`,
this only matters for adapters that have to synthesise one.

`totals().sessions` reports how many sessions currently hold state.

## Public result shape

Every `prune` call returns a `PruneResult`:

```
{ action, before, after, pruned, cold, saved }
```

- `action` — `"rewrite" | "replay" | "skip" | "ignored"`.
- `before` / `after` — char sizes of the message array before and after.
- `pruned` — parts carrying a stub this call, whether freshly planned or replayed.
- `cold` — how many of those are cold stubs.
- `saved` — `before − after`, in characters.

`totals()` returns process-wide counters:

```
{ saved, rewrites, replays, skips, sessions }
```

`saved` is cumulative characters removed; `rewrites`, `replays`, and `skips`
count each action type; `sessions` is the current number of live sessions.

## What is never touched

- **Persisted history.** `opencode.db` and the stored messages are never
  mutated. `chaff` only rewrites the message array of the request in flight, in
  place, as the host hook contract expects.
- **`system` and `tools`.** They are outside the pruner's scope and the guard.
- **The semantics of what was done.** Stubs replace output text; they never
  alter tool calls, roles, or ordering.
