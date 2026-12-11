# 0018. Import boundaries exempt type-only imports

- Status: Accepted
- Date: 2026-12-11

## Context

[0013](0013-source-layout.md) enforces layered import boundaries with a
test that scans import specifiers. The pure-Bun migration ([0015](0015-webui-stack.md)
revisit path: Elysia backend + Eden Treaty client) needs the client
and the WebUI to reference the server's Elysia app **type** for
end-to-end type safety. A literal reading of 0013 forbids
`src/client/` importing anything from `src/server/`, even type-only.

## Decision

Type-only imports/exports (`import type`, `export type`) are exempt
from the boundary test. They are erased at compile time and create no
runtime dependency, so the runtime layering 0013 protects is unchanged:
no frontend (or client) code executes server code, and the server
still imports frontends never.

Runtime (value) imports remain fully policed by the test.

## Consequences

- `SessionClient` and the WebUI may use
  `treaty<typeof import("../server/app.ts").SessionApp>` (or an
  equivalent re-exported app type) for Eden Treaty typing.
- The exemption is narrow: `import { type X }` mixed inline specifiers
  still count as runtime imports to the checker, because the module
  itself is loaded at runtime.
- If a type-only import ever smuggles a runtime side effect, that is a
  code-review problem, not a boundary-test problem; the test cannot
  see erased imports by design.
