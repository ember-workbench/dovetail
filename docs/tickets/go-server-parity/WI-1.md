# WI-1 Define the Go module and host contracts

Give a Go host an importable server with a standard HTTP mount.

## In scope

- Define the module at `go/go.mod` with Go 1.25.0.
- Define the approved constructor, mount, shutdown, and host hooks under `go/`.
- Add module-local checks that run `go vet ./...` and `golangci-lint run` from `go/`.
- Pin a `golangci-lint` version that supports Go 1.25.0. Document how to run the checks.

## Implementation

Use the reference behavior in these files when you add the Go code and tests.

- [packages/server/src/options.ts](../../../packages/server/src/options.ts)

## Acceptance

A Go 1.25.0 test app mounts the handler beside its own routes and shuts it down.
Both checks pass on the first commit that adds the module.

## Pages

- [PRD work item](../../prd/2027-01-02-go-server-parity/index.html#WI-1)
- Requirements: [FR-1](../../prd/2027-01-02-go-server-parity/index.html#FR-1), [NFR-3](../../prd/2027-01-02-go-server-parity/index.html#NFR-3)

## Suggested skills

- `implement`, `build-backend`, and `code-quality`

## Ticket fields

- Kind: Build
- Priority: High
- Estimate: 0.5 / 1 / 2 days (optimistic / likely / pessimistic)
- Blocked by: [D1](D1.md)
