# WI-6 Serve WebSocket sessions

Connect the existing WebSocket client to the Go server.

## In scope

- Mount the WebSocket upgrade at the existing route under the host prefix.
- Pass text frames through the session boundary and apply the existing limits and close rules.

## Implementation

Use the reference behavior in these files when you add the Go code and tests.

- [docs/adr/0032-each-server-each-transport.md](../../../docs/adr/0032-each-server-each-transport.md)
- [packages/server/src/socket.ts](../../../packages/server/src/socket.ts)

## Acceptance

The existing client can connect and sync. Tests verify frame and close behavior.

## Pages

- [PRD work item](../../prd/2027-01-02-go-server-parity/index.html#WI-6)
- Requirements: [FR-2](../../prd/2027-01-02-go-server-parity/index.html#FR-2), [NFR-2](../../prd/2027-01-02-go-server-parity/index.html#NFR-2)

## Suggested skills

- `implement`, `build-backend`, and `code-quality`

## Ticket fields

- Kind: Build
- Priority: Medium
- Estimate: 0.5 / 1.5 / 3 days (optimistic / likely / pessimistic)
- Blocked by: [D2](D2.md), [WI-2](WI-2.md), [WI-3](WI-3.md)
