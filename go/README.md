# Dovetail Go server

This module defines the host contracts and session protocol for Dovetail on Go 1.25.0.
See [ADR-0042](../docs/adr/0042-go-server-host-contracts/index.html) and
[ADR-0043](../docs/adr/0043-go-session-state-machine/index.html).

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

## Session limits

The server reads one frame at a time. It waits for the current reply before it reads the next
frame. Each transport also limits the data in its buffers.

Set `Options.Limits` to change a limit. A zero value selects the default.

| Limit                  | Default                |
| ---------------------- | ---------------------- |
| `MaxMessageBytes`      | 1 MiB                  |
| `MaxNameLength`        | 256 UTF-16 code units  |
| `MaxDepth`             | 32 nested JSON values  |
| `MaxConnections`       | 10,000 sessions        |
| `MaxMessagesPerSecond` | 200 frames per session |
| `MaxSignalBytes`       | 16,384 bytes           |
| `HelloTimeout`         | 10 seconds             |
| `WriteTimeout`         | 10 seconds             |

## Run the checks

Use Go 1.25.0 for the checks. Install the `golangci-lint` binary from the
[v2.4.0 release](https://github.com/golangci/golangci-lint/releases/tag/v2.4.0). Put it on `PATH`.

Run the checks from the repository root.

```sh
GOTOOLCHAIN=go1.25.0 sh go/check.sh
```

The script checks the linter version and runs `go test ./...`, `go vet ./...`, and
`golangci-lint run` from `go/`.
