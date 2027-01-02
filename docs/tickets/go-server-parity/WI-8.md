# WI-8 Serve Socket.IO sessions

Connect the existing Socket.IO client to the Go server.

## In scope

- Serve the endpoint on the default namespace under the host prefix.
- Apply the existing frame events, close events, packet limits, and connection limits.

## Implementation

Use the reference behavior in these files when you add the Go code and tests.

- [docs/adr/0032-each-server-each-transport.md](../../../docs/adr/0032-each-server-each-transport.md)
- [packages/server/tests/socketio.test.ts](../../../packages/server/tests/socketio.test.ts)

## Acceptance

The existing client can sync over WebSocket and with HTTP long-polling alone.

## Pages

- [PRD work item](../../prd/2027-01-02-go-server-parity/index.html#WI-8)
- Requirements: [FR-2](../../prd/2027-01-02-go-server-parity/index.html#FR-2), [NFR-2](../../prd/2027-01-02-go-server-parity/index.html#NFR-2)

## Suggested skills

- `implement`, `build-backend`, and `code-quality`

## Ticket fields

- Kind: Build
- Priority: Medium
- Estimate: 1.5 / 3 / 5 days (optimistic / likely / pessimistic)
- Blocked by: [D2](D2.md), [WI-2](WI-2.md), [WI-3](WI-3.md)
