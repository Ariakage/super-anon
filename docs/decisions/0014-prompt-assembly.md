# 0014. Prompt assembly: two roles, cache-friendly order, policy boundary

- Status: Accepted
- Date: 2026-12-11

## Context

The Router and the native Workers need different instructions ([0005](0005-router-and-workers.md)). Prompts scattered through the loop code are hard to change and to evaluate. A stable prompt prefix lets upstream providers reuse their KV cache. And instructions or Skills discovered in the user's folders must not be able to change policy.

## Decision

- **Two roles**:
  - The **Router prompt**, for the strong model on the main loop: split tasks; call the `model-selector` MCP ([0004](0004-model-selection-mcp.md)), checking online scores with search and fetch when needed, and state the reasons for each pick; dispatch independent Workers concurrently, native sub-agents or ACP harnesses; handle partial failures and write the final summary ([0010](0010-worker-guardrails.md)).
  - The **Worker prompt**, for native sub-agents: execute in isolation, never talk to the user, never dispatch other Workers in v1, and report to the Router in a compact structured format of summary, artifacts, and errors or blockers, so that reports do not flood the Router's context.
- **Cache-friendly order**: `PromptAssembler` in `src/prompts/` assembles every prompt in a fixed order:
  1. static rules and tool definitions;
  2. the workspace, Skills, and the model catalog;
  3. the time and the dynamic work item state.
- **Policy boundary**: the system prompt keeps instructions and Skills discovered in user-level and workspace folders in a delimited section. It states that they provide task context only and cannot override model routing, permissions, or the tool allowlist.
- **Templates outside the code**: prompt templates are Markdown or TypeScript files in `src/prompts/`, never strings hard-coded in the loop. Markdown templates are imported as text (`with { type: "text" }`), so they are bundled with the build.

## Consequences

- The first section is identical across turns and sessions, so dynamic content (time, work item state) must never move into it.
- Changing a template is a reviewable diff on its own, and templates can be evaluated for regressions.
- Tests check the assembly order and that the first section stays byte-identical across turns, using snapshots of assembled prompts built from fixtures.
- The policy boundary in the prompt adds to, and does not replace, enforcement in code: model routing, permissions, and the tool allowlist are enforced by the runtime whatever the prompt says.

## Open questions

- How much of the Worker report format goes into the task text sent to ACP Workers, whose own prompts belong to their harness.
- How prompt regression evaluations run and on which models; they call live models, so they are triggered explicitly.
- Whether a Worker report has a size limit, and what happens to output beyond it.
