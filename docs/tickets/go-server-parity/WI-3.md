# WI-3 Sync rooms and relay documents

Keep authorized room members in sync with the host and each other.

## In scope

- Implement joins, snapshots, ordered feeds, cursor replay, reset, and host writes.
- Relay and store document updates. Remove session awareness on leave or close.
- Expose host operations that publish and remove resources.

## Implementation

Use the reference behavior in these files when you add the Go code and tests.

- [packages/server/src/room.ts](../../../packages/server/src/room.ts)
- [packages/server/src/server.ts](../../../packages/server/src/server.ts)

## Acceptance

Tests cover refused access, write acknowledgments, replay or reset, and awareness cleanup.

## Pending protocol change

If [PR #83](https://github.com/ember-workbench/dovetail/pull/83) merges before the Go release, use ADR 0045 for room access and document errors.

- Check current join rights when the host calls `reauthorize` after a permission change.
- Document that the host must check each module room by exact name or check all rooms for the user.
- Remove access to the affected room and clear its awareness. Keep the connection and its other rooms active.
- Recheck a join if it overlaps a permission change. Check membership again after a document store read.
- Send `room` and `doc` on a refused document operation. Send only `room` when the server removes a session from a room.

## Pages

- [PRD work item](../../prd/2027-01-02-go-server-parity/index.html#WI-3)
- Requirements: [FR-4](../../prd/2027-01-02-go-server-parity/index.html#FR-4), [NFR-1](../../prd/2027-01-02-go-server-parity/index.html#NFR-1), [NFR-2](../../prd/2027-01-02-go-server-parity/index.html#NFR-2)

## Suggested skills

- `implement`, `build-backend`, and `code-quality`

## Ticket fields

- Kind: Build
- Priority: High
- Estimate: 2 / 4 / 7 days (optimistic / likely / pessimistic)
- Blocked by: [WI-2](WI-2.md)
