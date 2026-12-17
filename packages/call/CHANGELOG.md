# @dovetail-ts/call

## 2.4.0

### Patch Changes

- @dovetail-ts/core@2.4.0
  - @dovetail-ts/protocol@2.4.0

## 2.3.1

### Patch Changes

- 86ba084: Fix: a call through a server with real latency no longer stops at the start. When two people
  joined at the same time, both sides sent an offer, and Chrome could not answer after the polite
  side rolled back its offer ("Failed to start SCTP transport"). Now only the impolite side sends
  the first offer. The polite side sends an offer of its own after its first answer, if it has
  tracks.
- @dovetail-ts/core@2.3.1
  - @dovetail-ts/protocol@2.3.1

## 2.3.0

### Minor Changes

- f755bb5: Add `@dovetail-ts/call`, the call core (ADR 0033): `PeerLink` (perfect negotiation), the
  `CallMachine` statechart, `Call` with audio, video and screen tracks, `MeshTransport` for up to
  4 people, `connectionSignaling`, `presenceRoster` and `meshCall`. No UI and no default STUN or
  TURN server.
- f755bb5: Add `ChannelPresence` and the `channelPresence` option of `meshCall` (WI-C4, ADR 0033): the
  presence of a room also goes on the data channel of each link. It is off by default. The server
  path stays, the user id comes only from the server, and a closed channel falls back to the server.
- f755bb5: A server with a bus sends a signal to a session on another server of the app as a `signal` bus
  message (ADR 0033). The server of the sender makes the checks, and the server of the target gives
  the signal only to a session of version 2 in the room. `PostgresServerBus` carries it with no
  change. Update all the servers of an app before you turn `signals` on.

### Patch Changes

- Updated dependencies [f755bb5]
  - @dovetail-ts/protocol@2.3.0
  - @dovetail-ts/core@2.3.0
