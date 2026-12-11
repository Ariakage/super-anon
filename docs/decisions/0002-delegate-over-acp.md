# 0002. Delegate to third-party harnesses over ACP

- Status: Accepted
- Date: 2026-12-11

## Context

As a Super Agent, anon hands work to third-party agent harnesses. A shared protocol avoids writing a custom adapter for each harness.

## Decision

- anon talks to third-party harnesses over ACP, Zed's [Agent Client Protocol](https://agentclientprotocol.com). anon acts as the ACP client, and each harness runs as an ACP agent.
- anon uses the official TypeScript SDK, [`@agentclientprotocol/sdk`](https://github.com/agentclientprotocol/typescript-sdk), and targets ACP protocol version 1.
- The client is generic: any ACP agent works once its launch command is configured, with no special cases for individual agents.
- Acceptance runs against two real harnesses: Codex through the `codex-acp` adapter, and Gemini CLI through `gemini --acp`.
- ACP harnesses are one of the two kinds of Workers ([0005](0005-router-and-workers.md)).

## Consequences

- anon starts and owns each harness process, including its start, cancellation, timeout, and cleanup.
- An abnormal exit of a harness process ends that Worker with a failure report to the Router; it does not stop the main loop ([0010](0010-worker-guardrails.md)).
- When a harness asks for permission, anon decides under its own permission rules and never grants more than it holds.
- Harness output is untrusted input and is validated before use.
- The SDK is a runtime dependency; it keeps the protocol implementation in step with the specification.
- Automated tests use ACP agent doubles. The acceptance runs need Codex and Gemini CLI installed, so they are triggered explicitly and are not part of the default offline suite.
- 2026-12-11: Google deprecated Gemini Code Assist OAuth for individuals — the Gemini CLI sign-in now tells users to migrate to the Antigravity suite. The Antigravity CLI (`agy acp`, an ACP stdio server speaking protocol version 1) was acceptance-tested the same day and is a third accepted harness. `gemini --acp` remains accepted where API-key authentication is configured; the gated acceptance tests cover all three (`ANON_ACP_CODEX_COMMAND`, `ANON_ACP_GEMINI_COMMAND`, `ANON_ACP_AGY_COMMAND`).

## Open questions

- Which client capabilities anon offers harnesses in v1 (file system access, terminals), and under which permission rules.
