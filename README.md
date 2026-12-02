# chaff

> **Keep the grain. Drop the chaff.**

Cache-aware context pruning for AI coding agents.

Coding agents re-send the whole conversation on every step. Measured on a real
OpenCode session, most of the model-visible history is tool output — file reads
from many steps ago — and every new step pays for that dead weight in tokens, in
latency, and in the provider's prompt-cache reads.

`chaff` shrinks the outgoing request by replacing stale tool output with short,
deterministic stubs. It never touches persisted history: only the request in
flight is rewritten.

## Why chaff

Existing pruners (DCP and its forks, ACP, harness-kit) shrink context by editing
the message prefix. That can invalidate the provider prompt cache and make the
next request *more* expensive than doing nothing. `chaff` is the pruner that does
the economics:

- **Deterministic replay.** Every stub is memoised by position and content
  fingerprint and replayed byte for byte on the following steps, so the cached
  prefix stays identical between rewrites.
- **Rewrite guard.** A rewrite costs one cache miss on everything left verbatim.
  The rewrite only happens when the cache reads the new stubs save over the next
  `reuseSteps` steps exceed that miss.
- **Odd-view detection.** Compaction, revert, branches, and retries produce a
  history the stubs no longer match. A single disagreeing view is replayed only;
  a second, growing view with the same head means the history really changed and
  the memo resets.

That combination — deterministic replay + rewrite guard + odd-view handling — is
what makes `chaff` the only pruner that prices the prompt cache instead of just
cutting context.

## Numbers

Measured on real OpenCode sessions, **in characters, not tokens**:

| Request | Before | After | Change |
|---|---|---|---|
| general worker | 1 181 426 chars | 169 595 chars | −86% |
| orchestrator | 513 292 chars | 237 596 chars | −54% |

Sizes everywhere in this project are characters of the serialised message array,
not tokens, and not money.

## Install

Requires **Node 24+** (OpenCode host). MIT. Zero runtime dependencies except
`@opencode/plugin`.

The package is not yet published to npm. Install it straight from GitHub:

```
opencode plugin add github:Tozix/chaff@main
```

Once it is published, the npm form will work too:

```
opencode plugin add chaff
```

Or add it to `opencode.json` by hand (the GitHub form today):

```json
{
  "plugins": ["github:Tozix/chaff@main"]
}
```

With options:

```json
{
  "plugins": [
    { "package": "chaff", "options": { "keepSteps": 8, "cacheReadPrice": 0.2 } }
  ]
}
```

## Options

Every option and its default:

| Option | Default | Meaning |
|---|---|---|
| `agents` | `["lead","build","general","tester"]` | Agents the pruner applies to; others are `ignored`. |
| `keepSteps` | `8` | Newest assistant steps kept verbatim. |
| `coldAfterSteps` | `24` | Results older than this collapse to a cold stub. |
| `coldLines` | `3` | Lines kept in a cold stub. |
| `minChars` | `1200` | Results smaller than this are left alone. |
| `headLines` | `12` | Lines kept in a normal stub head. |
| `tailLines` | `3` | Lines kept in a normal stub tail. |
| `batchSteps` | `8` | Minimum frozen steps between rewrites. |
| `pruneReasoning` | `true` | Drop reasoning blocks of settled steps. |
| `cacheReadPrice` | `0.2` | Provider cache-read price as a fraction of input price. |
| `reuseSteps` | `16` | Steps a rewrite is assumed to pay off over. |
| `minSteps` | `24` | No rewrite before this many assistant steps. |
| `enabled` | `true` | Set `false` to disable the plugin. |
| `debug` | `false` | Write a debug log to `os.tmpdir()/chaff.log`. |

`prune` requires a `sessionID`; OpenCode always passes one. A call without it is
`ignored` and creates no state, so one session's stubs never leak into another.
`totals().sessions` reports how many sessions currently hold state (bounded to
64 by an LRU).

## How it works

The guard math, the prefix-cache model, replay determinism, and the odd-view
state machine are in [`docs/how-it-works.md`](docs/how-it-works.md). What is
planned next is in [`docs/roadmap.md`](docs/roadmap.md).

## License

MIT © 2026 Tozix
