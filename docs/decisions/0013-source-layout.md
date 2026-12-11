# 0013. Source layout: one package, layered directories

- Status: Accepted
- Date: 2026-12-11

## Context

The headless runtime ([0011](0011-headless-runtime-event-stream.md)) needs a boundary that frontends cannot cross by accident. The user chose one package with layered directories over Bun workspaces.

## Decision

The repository is one Bun package with one `package.json`:

| Directory | Holds | May import |
| --- | --- | --- |
| `src/protocol/` | Event and Session API types | nothing else in `src/` |
| `src/prompts/` | Prompt templates and `PromptAssembler` ([0014](0014-prompt-assembly.md)) | `src/protocol/` |
| `src/runtime/` | The headless core: Router, Workers, model access, tools, model selection | `src/protocol/`, `src/prompts/` |
| `src/server/` | The local service behind `anon serve` ([0012](0012-resident-local-service.md)) | `src/runtime/`, `src/protocol/` |
| `src/client/` | The Session API client, usable in Bun and in browsers | `src/protocol/` |
| `src/cli/` | One-shot commands | `src/client/`, `src/protocol/` |
| `src/tui/` | The interactive terminal UI | `src/client/`, `src/protocol/` |
| `src/web/` | The WebUI | `src/client/`, `src/protocol/` |
| `src/channels/` | The v2 chat channel adapters | `src/client/`, `src/protocol/` |
| `integrations/magpie/` | The Magpie agent plugin ([0003](0003-connect-to-magpie-as-an-agent.md)) | nothing in `src/` |

- The `anon` entry point hands `anon serve` to `src/server/`; every other command runs as a client.
- A test reads the imports under `src/` and fails when one crosses these lines; in particular, nothing in `src/runtime/` imports a frontend, the client, or the server.

## Consequences

- The boundaries rest on a test, not on package boundaries, so the test runs with the default suite.
- New directories follow the same rule: a frontend reaches the runtime only through the client.

## Open questions

- Where the WebUI's browser code is bundled, and whether the service serves the bundle from memory or from files. Resolved in V1-18: the service bundles `src/web/main.ts` with `Bun.build` (browser target) at startup and serves HTML + bundle from memory; the server reads `src/web/` files by path rather than importing the web zone (0013 boundaries preserved).
