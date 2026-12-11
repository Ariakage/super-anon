# 0007. Long-term memory shared across sessions

- Status: Accepted
- Date: 2026-12-11

## Context

The architecture sketch attaches long-term memory to the Super Agent, persisting across sessions and shared across entry points.

## Decision

anon keeps long-term memory that persists across sessions and is shared across surfaces and channels.

## Consequences

- Shared memory crosses users and chats, so its scope and isolation rules must be settled before it ships.

## Open questions

- Storage, retention, and forgetting.
- Scope and isolation: what is shared across users, groups, and surfaces, and how secrets stay out.
- When this lands: it is not yet scheduled ([0008](0008-v1-core-skeleton-scope.md)).
