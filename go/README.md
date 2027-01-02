# Dovetail Go server

This module defines the host contracts for Dovetail on Go 1.25.0. See
[ADR-0042](../docs/adr/0042-go-server-host-contracts/index.html).

## Mount the handler

Import `github.com/ember-workbench/dovetail/go` as `dovetail`. Create a server with
`dovetail.New(dovetail.Options{})`. Mount it on the same `http.ServeMux` as the host routes.

```go
mux.Handle("/dovetail/", http.StripPrefix("/dovetail", server))
```

The host handles process signals. Call `server.Shutdown(ctx)` before the host stops its
HTTP server so Dovetail can close its own streams first.
This work item serves HTTP 501 on Dovetail routes until the protocol handlers are available.
The Dovetail handler serves HTTP 503 after shutdown starts.

## Run the checks

Use Go 1.25.0 for the checks. Install the `golangci-lint` binary from the
[v2.4.0 release](https://github.com/golangci/golangci-lint/releases/tag/v2.4.0). Put it on `PATH`.

Run the checks from the repository root.

```sh
GOTOOLCHAIN=go1.25.0 sh go/check.sh
```

The script checks the linter version and runs `go test ./...`, `go vet ./...`, and
`golangci-lint run` from `go/`.
