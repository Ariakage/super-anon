# 0010. Worker guardrails in v1

- Status: Accepted
- Date: 2026-12-11

## Context

In v1 the Router runs several Workers concurrently ([0005](0005-router-and-workers.md)). Without limits, a Worker can loop forever or run up cost. One failing Worker could take the whole task down. And a CLI that prints nothing while Workers run looks hung.

## Decision

- **Limits, on by default**:
  - a maximum number of concurrent Workers, with a default between 3 and 5; Workers beyond it wait in a queue;
  - a maximum number of turns per Worker;
  - a timeout per Worker.

  A Worker that reaches its turn limit or its timeout is stopped.
- **Partial failure does not stop the Router**: when some Workers fail, time out, or hit their turn limit (for example, when an ACP harness process exits abnormally), the main loop goes on. Once every Worker of a dispatch has settled, the Router receives the successful results and the errors together, and the strong model decides whether to retry, fall back, or summarize with what it has. anon does not retry on its own.
- **Live status in the CLI**: while Workers run, the CLI shows each Worker's model (or its harness, for an ACP Worker), its state (queued, running, done, failed, or timed out), and its elapsed time, and keeps updating so that there is never a long stretch without output.

## Consequences

- The work item state interface ([0005](0005-router-and-workers.md)) carries these states, so the CLI, and later surfaces, can show them.
- A failure report names the Worker, the kind of failure (error, timeout, turn limit, or abnormal exit), and its message.
- Stopping an ACP Worker includes stopping its harness process ([0002](0002-delegate-over-acp.md)).
- Tests cover the limits, partial failure, and the status output, using model and ACP agent doubles.

## Open questions

- The exact defaults for the concurrency limit, the turn limit, and the timeout, set and recorded during implementation.
- Whether and how users override the limits.
- Whether a failure report includes the Worker's partial output.
- How the CLI shows status when its output is not a terminal, for example when piped or in CI.
