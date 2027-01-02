# WI-5 Verify host stores and fan-out

Support in-memory defaults and shared host storage across processes.

## In scope

- Provide memory implementations of the approved storage interfaces.
- Apply the approved store and fan-out guarantees and document the guarantees for host implementations.

## Implementation

Use the reference behavior in these files when you add the Go code and tests.

- [packages/server/src/stores.ts](../../../packages/server/src/stores.ts)
- [packages/server/tests/bus.test.ts](../../../packages/server/tests/bus.test.ts)

## Acceptance

One process can run with memory stores. Two processes can deliver an ordered feed and replay or reset after reconnect.

## Pending protocol change

If [PR #83](https://github.com/ember-workbench/dovetail/pull/83) merges before the Go release, test `reauthorize` across two processes.
Each process must check its own sessions. The host call waits for local checks and reports a bus publish failure.
Document when access ends on the other process.

## Pages

- [PRD work item](../../prd/2027-01-02-go-server-parity/index.html#WI-5)
- Requirements: [FR-6](../../prd/2027-01-02-go-server-parity/index.html#FR-6), [NFR-2](../../prd/2027-01-02-go-server-parity/index.html#NFR-2)

## Suggested skills

- `implement`, `build-backend`, and `code-quality`

## Ticket fields

- Kind: Build
- Priority: Medium
- Estimate: 1.5 / 3 / 5 days (optimistic / likely / pessimistic)
- Blocked by: [WI-3](WI-3.md), [WI-4](WI-4.md)
