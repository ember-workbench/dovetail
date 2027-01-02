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
The WebSocket route is `GET /dovetail/ws`. SSE and Socket.IO use `GET` and `POST` at
`/dovetail/sse` and `/dovetail/socket.io`.
The Dovetail handler serves HTTP 503 after shutdown starts.

## WebSocket sessions

The WebSocket route uses Coder WebSocket v1.8.15. See
[ADR-0044](../docs/adr/0044-go-websocket-library/index.html).
Use the existing Dovetail WebSocket transport with the mounted URL.
The host can supply `Options.WebSocketOrigins` to allow additional browser origins.
Each pattern matches an origin host. A pattern with a scheme matches the scheme and host.

The server checks the message size before it passes a text frame to the session.
It sends a WebSocket ping at each `PingInterval`. It closes a connection that does not answer
within that interval. The Dovetail protocol also supports its own JSON ping and pong.

## SSE sessions

The existing SSE transport opens a stream and reads its `open` event. It sends each client
frame to the same route in a separate POST. The POST includes the connection ID in
`Dovetail-Connection` and the same `Authorization` header as the stream.

If the host supplies a bus, all SSE POST frames go through it. The server that owns the
stream compares the header digest before it accepts a frame. The bus receives the digest
of the authorization header and the Dovetail frame. Use a trusted bus for protocol frames.

## Socket.IO sessions

Use the existing Dovetail Socket.IO transport with the mounted URL
`https://example.com/dovetail/socket.io`. The route supports the default namespace
over WebSocket and HTTP long-polling. The default client can start with polling
and upgrade to WebSocket. See [ADR-0046](../docs/adr/0046-go-socketio-library/index.html).

The route accepts requests when the `Origin` host matches the request host or when
the client omits the `Origin` header.
If a load balancer serves more than one Go server, use sticky routing for a polling
session and its upgrade request. Each server keeps its own Engine.IO sessions.

## Rooms and documents

Use `Options.Authorize` to check join and write rights. A client must join a room before
it can write, sync a document, or send awareness. The server checks write rights again
for each write and document update. A per-user room accepts only its owner.

Return the current room data from `Options.Snapshot`. The server sends it after a join
with no cursor or an expired cursor. Use `Server.Publish` and `Server.Remove` to send
host changes to local members. Each operation gives the cursor after the change.

Set `Options.Documents` to store opaque document updates. The server calls the store
before it relays an update. It loads the updates in store order when a member requests
a sync. The default document store holds updates in memory.

## Peer signals

Set `Options.Signals` to enable protocol version 2. Set `Options.AuthorizeSignal`
to control who can send signals in each room. The sender and the target must join
the same room. Set `Options.ICEServers` to include ICE servers in the version 2 welcome.

A signal goes to one session. It has no acknowledgment or replay. With a shared
bus, the sender's server checks the signal and the target's server delivers it to
a version 2 session in the room. The default limits are 16,384 bytes of signal
data, 20 signals per second, and 60 signals in a burst.

## Notifications

Configure `Options.Authenticate` to identify each user.
The default notification store holds records in memory. Set `Options.Notifications` to use a host store.
Use `Server.Notify` to create a notification for one user. Use `Server.MarkRead`,
`Server.Archive`, and `Server.MarkAllRead` to change its state from the host.
These operations send changes to the recipient's room. A client can set each state time once.

Use `GET /dovetail/notifications` to list notifications. Send the user's bearer token.
The `filter` query accepts `all`, `unread`, or `archived`. The default is `all`.
The `limit` defaults to 20 and has a maximum of 100.
Send the returned `meta.next` cursor as `before` to get the next page.
Use `POST /dovetail/notifications/read-all` with the same token to mark active notifications read.

## Stores and fan-out

The default stores last for the life of one process. For production, provide durable stores.
For several processes, each server uses the same durable stores and a shared bus.
`MemoryBus` connects servers in one process for tests.

Commit each store mutation before it returns. The document store keeps append order.
The notification store applies each mutation atomically for its recipient.
Its list cursors must remain valid after a notification leaves a filter.

The bus delivers events in order from each publisher. `Subscribe` returns when delivery can start.
Its context stays active until shutdown. `Close` ends a subscription and unblocks `Next`.
Use `Next` to report a delivery gap. The server closes affected sessions, discards their feed
history, and subscribes again. A client gets a reset for a cursor from another server or an
incomplete local history. The host snapshot and document store supply the current state.

If publication fails after a store commit, the local result stays in effect.
The server reports the bus error through `Options.OnError`.

## Session limits

The server reads one frame at a time. It waits for the current reply before it reads the next
frame. Each transport also limits the data in its buffers.

Set `Options.Limits` to change a limit. A zero value selects the default.

| Limit                  | Default                   |
| ---------------------- | ------------------------- |
| `MaxMessageBytes`      | 1 MiB                     |
| `MaxNameLength`        | 256 UTF-16 code units     |
| `MaxDepth`             | 32 nested JSON values     |
| `MaxConnections`       | 10,000 sessions           |
| `MaxMessagesPerSecond` | 200 frames per session    |
| `MaxSignalBytes`       | 16,384 bytes              |
| `MaxRooms`             | 100 rooms per session     |
| `FeedHistory`          | 1,000 operations per room |
| `FeedHistoryBytes`     | 1 MiB per room            |
| `RoomIdleTimeout`      | 10 minutes                |
| `AwarenessTimeout`     | 30 seconds                |
| `HelloTimeout`         | 10 seconds                |
| `WriteTimeout`         | 10 seconds                |
| `PingInterval`         | 30 seconds                |

## Run the checks

Use Go 1.25.0 for the checks. Install the `golangci-lint` binary from the
[v2.4.0 release](https://github.com/golangci/golangci-lint/releases/tag/v2.4.0). Put it on `PATH`.

Run the checks from the repository root.

```sh
GOTOOLCHAIN=go1.25.0 sh go/check.sh
```

The script checks the linter version and runs `go test ./...`, `go vet ./...`, and
`golangci-lint run` from `go/`.
