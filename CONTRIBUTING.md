# Contributing

Thanks for helping. `chaff` is small on purpose: one core file, one adapter,
zero runtime dependencies. Keep it that way.

## Setup

```
npm install
```

No build step. Tests run on TypeScript directly via Node 24's native type
stripping.

## Checks

Run both before opening a pull request:

```
npm test
npm run typecheck
```

- `npm test` — `node --test test/*.test.ts`, no test framework.
- `npm run typecheck` — `tsc --noEmit`.

CI runs `npm run typecheck` then `npm test` on Node 24 for every push and pull
request.

## Pull request rules

- **One feature per PR.** Small, reviewable diffs beat bundled changes.
- **A test for every branch you touch.** Every branch of the pruning logic has a
  named case in `test/core.test.ts` — add yours next to it.
- **Conventional commits.** `feat:`, `fix:`, `docs:`, `chore:`, `test:`. The
  changelog is kept by hand, semver.
- **Never mutate persisted history.** Only the outgoing message array is
  rewritten. A test that touches `opencode.db` will be rejected.
- **Do not add the guard to `system`/`tools`.** See
  [`docs/how-it-works.md`](docs/how-it-works.md) — the prefix-cache model
  deliberately excludes them.
- **No new runtime dependencies** except `@opencode/plugin`. Use the standard
  library first.

## Good first issues

- **HTTP proxy adapter** — start with the base-URL override and
  `/v1/messages`; see [`docs/roadmap.md`](docs/roadmap.md).
- **Bun test runner** — run the existing suite under Bun in CI.
- **Docs translations** — README and `docs/how-it-works.md` in other languages.
- **Stub format options** — an opt-in alternative stub layout for structured
  tool results.
