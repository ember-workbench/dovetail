# WI-9 Match the Node signal contract

Deliver protocol version 2 signals to authorized targets.

## In scope

- Apply the host signal policy, checks for room membership and targets, and the existing signal limits.
- Supply host ICE configuration when available. Deliver authorized signals across server processes.

## Implementation

Use the reference behavior in these files when you add the Go code and tests.

- [docs/adr/0033-webrtc-signals-and-calls.md](../../../docs/adr/0033-webrtc-signals-and-calls.md)
- [packages/conformance/src/signal-cases.ts](../../../packages/conformance/src/signal-cases.ts)

## Acceptance

The Go server passes the Node signal cases over WebSocket and SSE.

## Pages

- [PRD work item](../../prd/2027-01-02-go-server-parity/index.html#WI-9)
- Requirements: [FR-3](../../prd/2027-01-02-go-server-parity/index.html#FR-3), [NFR-1](../../prd/2027-01-02-go-server-parity/index.html#NFR-1)

## Suggested skills

- `implement`, `build-backend`, and `code-quality`

## Ticket fields

- Kind: Build
- Priority: Medium
- Estimate: 1 / 2 / 4 days (optimistic / likely / pessimistic)
- Blocked by: [WI-5](WI-5.md), [WI-6](WI-6.md), [WI-7](WI-7.md)
