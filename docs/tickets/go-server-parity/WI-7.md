# WI-7 Serve SSE sessions

Connect the existing SSE client to the Go server.

## In scope

- Serve the open event and frame stream with the existing connection ID.
- Accept ordered POST frames with the stream authorization rules. Route a POST to the stream owner when processes share fan-out.

## Implementation

Use the reference behavior in these files when you add the Go code and tests.

- [docs/adr/0032-each-server-each-transport.md](../../../docs/adr/0032-each-server-each-transport.md)
- [packages/server/tests/http.test.ts](../../../packages/server/tests/http.test.ts)

## Acceptance

The existing client can sync. Tests cover ordered delivery, stream authorization, and cleanup.

## Pages

- [PRD work item](../../prd/2027-01-02-go-server-parity/index.html#WI-7)
- Requirements: [FR-2](../../prd/2027-01-02-go-server-parity/index.html#FR-2), [NFR-2](../../prd/2027-01-02-go-server-parity/index.html#NFR-2)

## Suggested skills

- `implement`, `build-backend`, and `code-quality`

## Ticket fields

- Kind: Build
- Priority: Medium
- Estimate: 1 / 2 / 4 days (optimistic / likely / pessimistic)
- Blocked by: [WI-3](WI-3.md), [WI-5](WI-5.md)
