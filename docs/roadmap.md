# Roadmap

`chaff` v0.1 is an OpenCode plugin. The core logic in `src/core.ts` is a pure
factory over a message array with no harness imports, so adapters for other
harnesses are additive, not a rewrite. This file names what is left to build and
how.

## HTTP proxy adapter

The main piece of work after v0.1. Most harnesses (Codex, Claude Code, and
others) have no request-rewrite hook, so a local HTTP proxy is how the same
pruning reaches them: point the harness at the proxy, the proxy rewrites the
request body and forwards it upstream.

Sketch:

- **Base URL override.** The user sets the harness's API base URL to the local
  proxy. No patching, no hooks.
- **Endpoints.** Anthropic `/v1/messages` and OpenAI `/v1/chat/completions` plus
  `/v1/responses`. Each translates the request into `Message[]`, runs the
  pruner, and translates back.
- **Streaming pass-through.** Do not buffer the response. Only the outgoing
  request body is rewritten; the upstream response streams back untouched.
- **Reuse the core.** The proxy builds a `createPruner` instance per session and
  calls `prune` exactly as the OpenCode adapter does. No new pruning logic.
- **`chaff serve`.** A CLI subcommand that starts the proxy on a configurable
  port. Options come from a config file or flags with the same names and defaults
  as the plugin.
- **systemd unit.** Ship a sample `chaff.service` so the proxy can run as a user
  service and survive restarts.

Open questions for the implementer:

- Session identity over HTTP (header, path, or a hash of the system prompt) when
  the harness does not send a stable session ID.
- Mapping each provider's tool-result shape onto chaff's `{ type, name, result }`
  parts, and back.
- Whether `/v1/responses` needs a separate input/output shape or can share the
  chat-completions path.

## Ideas for contributors

- **Bun test runner.** Run the same `node:test` suite under Bun in CI, or add a
  Bun-native path.
- **More harness adapters.** Any harness with a request-rewrite hook can get a
  thin adapter over `createPruner`.
- **Docs translations.** README and `docs/how-it-works.md` in other languages.
- **Stub formats.** Alternative stub layouts (e.g. JSON-aware stubs for
  structured tool results) as an opt-in option.
- **Guard telemetry.** An opt-in local counter that reports how often the guard
  would have paid but was gated by `batchSteps` or `minSteps`.

Nothing here requires new runtime dependencies — the project stays zero-dep.
