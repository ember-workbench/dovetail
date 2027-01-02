# WI-2 Validate frames and negotiate sessions

Accept Dovetail frames through one validation and session boundary.

## In scope

- Apply the wire parser and frame size limit before the session handles a message.
- Implement the hello and welcome sequence, version selection, session limits, and close behavior.

## Implementation

Use the reference behavior in these files when you add the Go code and tests.

- [packages/protocol/src/parse.ts](../../../packages/protocol/src/parse.ts)
- [packages/server/src/session.ts](../../../packages/server/src/session.ts)

## Acceptance

Tests cover malformed and oversized frames, disabled signals, unsupported versions, and cleanup on close.

## Pages

- [PRD work item](../../prd/2027-01-02-go-server-parity/index.html#WI-2)
- Requirements: [FR-3](../../prd/2027-01-02-go-server-parity/index.html#FR-3), [NFR-1](../../prd/2027-01-02-go-server-parity/index.html#NFR-1), [NFR-2](../../prd/2027-01-02-go-server-parity/index.html#NFR-2)

## Suggested skills

- `implement`, `build-backend`, and `code-quality`

## Ticket fields

- Kind: Build
- Priority: High
- Estimate: 1 / 2 / 4 days (optimistic / likely / pessimistic)
- Blocked by: [WI-1](WI-1.md)
