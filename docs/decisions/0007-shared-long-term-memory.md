# 0007. Long-term memory shared across sessions

- Status: Accepted
- Date: 2026-12-11

## Context

The architecture sketch attaches long-term memory to the Super Agent, persisting across sessions and shared across entry points.

## Decision

- anon keeps long-term memory that persists across sessions, is shared across surfaces and channels, and is recalled on demand.
- It lands in v2. v1 defines only the hooks where memory plugs into the Router's loop ([0008](0008-v1-core-skeleton-scope.md)).

## Consequences

- Shared memory crosses users and chats, so its scope and isolation rules must be settled before it ships.

## Open questions

- Storage, retention, and forgetting.
- How on-demand recall decides what to fetch.
- Scope and isolation: what is shared across users, groups, and surfaces, and how secrets stay out.
