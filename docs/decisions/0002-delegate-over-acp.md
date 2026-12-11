# 0002. Delegate to third-party harnesses over ACP

- Status: Accepted
- Date: 2026-12-11

## Context

As a Super Agent, anon hands work to third-party agent harnesses. A shared protocol avoids writing a custom adapter for each harness.

## Decision

anon talks to third-party harnesses over ACP, Zed's [Agent Client Protocol](https://agentclientprotocol.com). anon acts as the ACP client, and each harness runs as an ACP agent.

## Consequences

- anon starts and owns each harness process, including its start, cancellation, timeout, and cleanup.
- When a harness asks for permission, anon decides under its own permission rules and never grants more than it holds.
- Harness output is untrusted input and is validated before use.
- Tests use ACP agent doubles, not installed harnesses.

## Open questions

- Which ACP agents to support first, and which ACP version to target.
