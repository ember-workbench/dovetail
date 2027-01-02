# WI-4 Serve private notifications

Deliver notifications and read state to the intended user.

## In scope

- Implement host notification operations, the private room feed, and read, seen, and archive state.
- Serve list and mark-all-read actions with the existing request and response formats.

## Implementation

Use the reference behavior in these files when you add the Go code and tests.

- [packages/server/src/notification-tools.ts](../../../packages/server/src/notification-tools.ts)
- [packages/server/tests/http.test.ts](../../../packages/server/tests/http.test.ts)

## Acceptance

Two users can verify recipient isolation, filtered results, pagination, and read-state changes.

## Pages

- [PRD work item](../../prd/2027-01-02-go-server-parity/index.html#WI-4)
- Requirements: [FR-5](../../prd/2027-01-02-go-server-parity/index.html#FR-5), [NFR-1](../../prd/2027-01-02-go-server-parity/index.html#NFR-1)

## Suggested skills

- `implement`, `build-backend`, and `code-quality`

## Ticket fields

- Kind: Build
- Priority: Medium
- Estimate: 1 / 2 / 4 days (optimistic / likely / pessimistic)
- Blocked by: [WI-3](WI-3.md)
