# 0015. WebUI stack: vanilla TypeScript bundled by Bun, no framework for now

- Status: Accepted
- Date: 2026-12-11

## Context

The WebUI (V1-18) is a local, single-user dashboard and chat surface served by `anon serve` on loopback: session list, live transcript, worker panel, and a composer, driven by the Session API and the event stream. Two stacks were considered:

1. **Current**: vanilla TypeScript in `src/web/` (a DOM-free view model plus a thin DOM wiring layer), bundled with `Bun.build` (browser target) at server start and served from memory, as resolved in [0013](0013-source-layout.md).
2. **Framework**: React + Tailwind CSS behind a dedicated web framework/toolchain (e.g. Vite dev/build, or an SSR framework).

Measured current size (2026-12-11): about 425 lines across `main.ts`, `view.ts`, and `index.html`; the produced bundle is about 24 KB. The server is already the API host (`Bun.serve` in `src/server/`), so there is no separate web server, routing, SSR, or SEO requirement.

## Decision

Keep the current vanilla TypeScript + `Bun.build` in-memory bundle. Do not add React, Tailwind, Vite, or an SSR framework for the WebUI as it stands.

If the stack is ever revisited, the agreed direction is a pure-Bun route, not a separate frontend toolchain:

- **Backend (`anon serve`)**: when the v2 API surface grows (channel webhooks, model/memory management APIs), migrate the service from the hand-rolled `Bun.serve` handler to **Elysia**, for its routing, validation, and Eden Treaty end-to-end type safety between server and client.
- **Frontend (WebUI)**: no Vite. Use **Bun's native HTML bundling with React and `bun-plugin-tailwind`**, talking to the Elysia server through an **Eden Treaty** client, so the whole stack stays on Bun and types flow from API routes to the UI.

## Consequences

- Zero web dependencies: nothing to install, audit, or keep in step; the bundle is built from the same source tree at startup, so page and server code can never drift apart, and it works fully offline.
- The import boundaries of [0013](0013-source-layout.md) stay simple: `src/web/` imports only `src/client/` and `src/protocol/`; the server reads `src/web/` by path instead of importing the web zone.
- Startup pays one `Bun.build` of a small entry (part of `startSessionServer`); at the current size this is not a user-visible cost, and assets can be cached or prebuilt later without changing the decision.
- Accepted limitation: hand-rolled DOM rendering and CSS. At the current surface (lists, transcript, panels, forms) this is adequate and the view model remains unit-testable without a browser.

Revisit triggers (any one is enough to reopen this decision):

- The WebUI grows into a multi-page management console (e.g. model-registry/provider editors, chat-channel administration, settings) with complex forms or large virtualized lists.
- A component library's accessibility or interaction patterns become necessary rather than hand-rollable.
- The team grows to several frontend contributors who need a shared component ecosystem.
- Bundle or startup cost stops being trivial at the then-current size.

## Open questions

- None blocking. If revisited, the evaluation should compare the pure-Bun route above (Elysia + Bun HTML bundling with React, `bun-plugin-tailwind`, and Eden Treaty) against staying vanilla at the then-current size, and record a new decision superseding this one. Migration timing is driven by API growth (channel webhooks and management APIs), not by frontend fashion.
