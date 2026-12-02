# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-02

### Added

- Initial public release, extracted from `context-prune` v3.1 into a
  harness-independent core (`createPruner`) plus an OpenCode adapter.
- Deterministic stub replay, the prompt-cache rewrite guard, and odd-view
  detection.
- Package and option names are compatible with `context-prune`, so migrating is
  a package-name change.

### Changed

- Logic split into `src/core.ts` (pure, no harness imports) and
  `src/adapters/opencode.ts` (thin wrapper over `ctx.session.hook("context")`),
  so future adapters reuse the core unchanged.

### Removed

- The `CONTEXT_PRUNE_OPTS` environment switch is **not carried over**. Public
  options come from `opencode.json` `options` only.

[0.1.0]: https://github.com/Tozix/chaff/releases/tag/v0.1.0
