# 0033: WebRTC in Dovetail: the signal frame, the call core and the trust of data channels

Status: proposed (2026-12-11). This ADR is work item WI-C1 of Track C in the plan of Biscuit
(`docs/prd/2026-12-11-calendar-and-meetings-plan.md` in the Biscuit repo). It narrows one
part of decision DEC-11 (see point 4). The maintainer must agree before WI-C2 starts.

## Context

Inlay needs calls between people in one room. Dovetail has no frame that sends a message to one
peer, and WebRTC needs that frame to connect two peers (`docs/protocol.md`, the list of frames).
The decisions that the maintainer already made:

- Up to 4 people connect peer to peer. A larger meeting uses LiveKit, and Inlay adds it (DEC-4).
- No Google service, so no Google STUN (DEC-7).
- Dovetail gets signaling, a call core and data channels (DEC-11).
- The signal frame works on four paths in the first version: the Node WebSocket server, Rails
  (Action Cable), Django (Channels) and the Vercel demo relay (ANS-3).

The plan states two limits for this work: the existing transports and adapters must not change
behavior (NFR-C1), and tests must need no person (NFR-C2).

### Facts about the code today

I read each item below in the code. Paths are in this repo, on `origin/main`, unless a path
names a branch.

- **A new frame type breaks an old client.** `parseMessage` fails on a `type` that is not in
  its list (`packages/protocol/src/parse.ts:322`). The WebSocket client then closes the
  connection with 1007 (`packages/transport-ws/src/index.ts:107`). The SSE and Cable clients do
  the same (`packages/transport-sse/src/index.ts:122`, `packages/transport-cable/src/index.ts:127`).
  An old server answers an unknown type with `invalid-message` and keeps the connection open
  (`packages/server/src/socket.ts`, method `receive`).
- **The rule for versions.** `docs/protocol.md` says that a change to the protocol needs a new
  version. An optional field that an old receiver can ignore is the only exception (ADR 0024).
  A new frame type is not such a field.
- **A peer has an id, but only for one connection.** The server makes `s-<uuid>` for each
  connection (`packages/server/src/server.ts:322`) and sends it in `welcome`
  (`server.ts:679`). The same id is `clientId` in awareness (`server.ts:849`) and `origin` in
  `doc-update` (`server.ts:806`). The id is new after each reconnect. The client keeps it in
  `Connection.session` (`packages/core/src/connection.ts:612`).
- **A server cannot find a member by id.** A room keeps its members in a `Set` of sessions
  (`server.ts:207`). A lookup by id is a scan, or a new map.
- **The protocol sends no member list.** The server sends no presence at a join
  (`docs/protocol.md`, "Server rules"). A client learns the ids of the other peers from
  awareness (`packages/core/src/awareness-link.ts`).
- **Rights.** `join` needs `authorize(user, room, 'join')`. `write`, `doc-update` and `doc-sync`
  step 2 need `'write'` (`server.ts:601-615`). Awareness needs only the join right, and passes
  `authorizeAwareness`, which can change the state. Without that hook, the server sets
  `state.user.id` to the id of the session (`server.ts:824-836`).
- **Limits.** `parseMessage` limits the size of a frame to 1 MiB. Only the Node server limits
  the frames of a connection (200 for each second, `server.ts:330` and `:366`). I found no such
  limit in the Ruby gem (`ruby/dovetail/lib/dovetail/server.rb`), and none in the Python server.
- **Errors.** A request with an `id` gets an `error` with `ref` (`server.ts:253`, `:618`). A
  `doc-update` has no `id`, so its refusal has no `ref`. The other peers get no message about
  it. `ERROR_CODES` is closed: a new code needs a new version (`packages/protocol/src/messages.ts:55`).
- **A bus message has a closed list too.** `#fromBus` throws on a type that it does not know,
  and the error goes to `onError` (`server.ts:494`).
- **Django is not on `main`.** The Django server, the Rack endpoints of the Rails gem and
  Socket.IO are on the branch `origin/claude/transports-everywhere` (ADR 0029 of that branch,
  accepted 2026-12-11). On `main`, Rails speaks only Action Cable. I read the Django code on
  that branch, and I name it as `branch:path:line`.

## Decisions

### 1. The signal frame

**The version.** The frame needs protocol version 2. Version 2 is version 1 plus the `signal`
frame and one optional field of `welcome`. The negotiation is the one that exists
(`negotiateVersion`, `packages/protocol/src/version.ts`).

- A server speaks version 2 only when the host turns on `signals` (see below). Without that
  option, a server speaks version 1 only, and nothing changes for it.
- A client sends `versions: [1, 2]` in `hello` (`connection.ts:491` sends `SUPPORTED_VERSIONS`).
  An old server picks 1. A server with `signals` off picks 1.
- A server sends `signal` only to a session that negotiated version 2. A client sends `signal`
  only after a `welcome` with version 2. Thus no old peer gets a frame that closes it.
- With version 1, the call core reports "calls are not available on this server". It does not
  retry.

**The frame.** The name is `signal`. It goes in both directions.

```json
{ "type": "signal", "id": "g1", "room": "meet:42", "to": "s-3c1f", "data": { "…": "…" } }
{ "type": "signal", "room": "meet:42", "from": "s-81f2", "user": { "id": "u1" }, "data": { "…": "…" } }
```

- `room`, `to` and `data` are what a client sends. `id` is a request id, as in `join`. `data` is
  a JSON object. The server does not read it.
- `from` and `user` are what a server sends. The server sets `from` to the session of the sender
  and `user` to the user of that session. It ignores a `from` or a `user` that a client sends.
  The receiver can thus trust both fields, as it trusts `clientId` in awareness.
- A client sends one peer in `to`. There is no broadcast. A peer finds the other peers through
  awareness, which has the session id in `clientId`.
- `parseMessage` checks `room`, `id`, `to` and `from` as names, and `data` as a JSON object. The
  checks of the direction (a client needs `to`) are in the server, as for `origin` of `doc-update`.
  `parseMessage` has no direction in its body checks.
- The frame is not stored. It has no cursor and no feed. A server that is down loses it.

**The peer address.** A peer is the session id of the `welcome`. The id changes at each
reconnect, and a Vercel WebSocket closes at `maxDuration` (ADR 0028). Thus the call core must
not use the session id as its own identity. The call core puts a random `peer` id and a `call`
id inside `data`, and shows the `peer` id in its awareness field. After a reconnect, it finds
the peers again by that field, and keeps the live `RTCPeerConnection`. The shape of `data` is
part of the call core (WI-C3). The server never reads it.

**FR-C1: who can send to whom.** The server checks each of these before it relays:

1. The sender has joined `room`. If not, the server answers `not-joined` with `ref`.
2. The host allows signals in `room`. The new option is
   `signals?: boolean | ((user, room) => boolean | Promise<boolean>)`. Its default is `false`.
   If it says no, the server answers `forbidden` with `ref`.
3. The target session is a member of `room` on the server that holds it. If not, the server
   drops the frame and sends no error.

A server must not send an error for a missing target. With more than one server, the sending
server cannot know if the target exists on another one. ADR 0028 has the same case for an
unknown SSE stream, and answers 202. A uniform silent drop also gives a peer no way to test
which session ids exist. The call core finds a dead peer by the end of its awareness state and
by a timeout.

**The auth hook.** No new hook decides each signal. `authorize(user, room, 'join')` ran at the
join of the sender, and the session is still a member. This is the rule of awareness (ADR 0024).
A signal changes no state of the room, so it needs no `'write'` right. The `signals` option is
the place where a host limits calls to some rooms or users. A host can also revoke a member by
closing its connection.

**Size.** `maxSignalBytes`, default 16 384. It is the UTF-8 size of `JSON.stringify(data)`.
Over it, the server answers `too-large` with `ref` and drops the frame. I chose this number
because the bus on Postgres sends a message over 7000 bytes through a table
(`packages/server/src/postgres.ts:350`), which is slower. A session description with escaped
JSON can be several kilobytes. I did not measure the size of a real offer from Chrome with 4
tracks. WI-C3 measures it and can change the default.

**Rate.** `maxSignalsPerSecond`, default 20, with a burst of 60. The values are a start. WI-C3
checks them with a real 4-person call. Over the limit, the server answers `rate-limited` with
`ref` and drops the frame. The connection stays open. The `id` lets the call core send the
frame again. This is the rule of `docs/protocol.md` for a frame with an `id`. The frame also
passes the existing limit of `maxMessagesPerSecond` on the Node server. One signal goes to one
peer, so a sender cannot multiply its traffic.

**Error codes.** No new code. `not-joined`, `forbidden`, `too-large`, `rate-limited` and
`invalid-message` are enough.

**TURN.** The server gives the ICE servers in `welcome`, in a new optional field:

```json
{
  "type": "welcome",
  "version": 2,
  "session": "s-81f2",
  "iceServers": [
    { "urls": ["turn:turn.example.com:3478"], "username": "1765450000:u1", "credential": "…" }
  ]
}
```

- The new server option is `iceServers?(user): IceServer[] | Promise<IceServer[]>`. It runs once
  for each connection, after `authenticate`, and only for a session of version 2. The shape
  of `IceServer` is the one of `RTCIceServer`.
- The option returns the credentials, so the host decides how it makes them. The host can use
  coturn with a shared secret, or the TURN service of LiveKit (DEC-10). A host that returns
  nothing sends no field.
- Dovetail has no default STUN or TURN server, and its code names no Google host (DEC-7).
- A user that `authenticate` refused never gets `welcome`, so never gets credentials. A host
  that uses `allowAnonymous` gets `user: null` in the hook and decides.
- A connection gets new credentials at each reconnect. The host sets the lifetime of the
  credentials. It must be longer than the longest call, or a TURN allocation can fail at its
  renewal. I did not verify how coturn treats a renewal after the expiry.
- I use `welcome` and not a second request frame, so that the protocol gets one new frame only.

**Conformance.** WI-C2 adds these cases to `conformanceCases()`: a signal between two members;
`not-joined`; `forbidden`; `too-large`; `rate-limited`; a drop for a target outside the room;
a drop for a target that never joined; no signal for a session of version 1; and `iceServers`
in `welcome`. Each server must pass them.

### 2. The four paths and the others

Each path relays a frame to one session and does not store it. The need and the limit of each
path:

| Path                 | What it needs                                                                                               | Limits                                                                                                             |
| -------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Node WebSocket       | A `#signal` method, a map of members by session id, the two limits, the `signals` and `iceServers` options. | Delay is one hop. Frames of one sender stay in order, because the server handles a connection one frame at a time. |
| Node with a bus      | A new `BusMessage` type `signal` with `room`, `from`, `to`, `user` and `data`.                              | See the Vercel row. A server that gets a `signal` for a room that it does not hold drops it.                       |
| Rails (Action Cable) | `dispatch` and `hello` in the gem. A `deliver_to(session, message)` on the fanout. A signal limiter.        | The delay and the order depend on the pub/sub adapter of the app. Not verified.                                    |
| Django (Channels)    | The same changes in `dovetail-sync` and in the channel layer link of `dovetail-django`. A signal limiter.   | The layer drops a message when the channel is full. Not verified: the order across groups.                         |
| Vercel demo relay    | The Node server with the Postgres bus (ADR 0028). The `signals` option.                                     | One NOTIFY for each signal, to each instance. A NOTIFY that no one hears is lost. Calls with no media server.      |

**Node WebSocket.** The server finds the target in `room.members` (`server.ts:207`). It adds a
map by session id, because a scan is slow in a large room. The queue of a connection keeps the
frames of one sender in order (`server.ts:343-347`).

**Node with a bus (and Vercel).** `BusMessage` gets the type `signal`. The server that holds the
target delivers the frame, after it checks that the target is a member of `room` (FR-C1, point
3). The bus rules of ADR 0027 and ADR 0028 stay: a bus gives the messages of one server in
order. A NOTIFY with no listener is lost (ADR 0028). The loss is allowed, because a signal is
short-lived, and the call core sends the offer again after a timeout. A mixed deploy has one
more limit. A server of an old release throws on the unknown bus type and calls `onError`
(`server.ts:494`). Update all the servers of an app before you turn `signals` on.

**Vercel.** The relay keeps a WebSocket on one instance, up to `maxDuration` (800 s or less,
ADR 0028). Two peers are often on two instances, so each signal goes through the bus. The relay
carries signals for peer-to-peer calls only. It cannot run a media server, because that needs a
long-lived process and UDP (the plan, "Facts checked"). A call that is longer than the
WebSocket gets one reconnect. The media stays, because it does not use the WebSocket. The
new session id is the reason for the `peer` id in `data`. The SSE route is a second path: a
signal in a `POST /sse` goes on the bus as a `frame` message and reaches the stream
(`packages/server/src/http.ts:153`). The delay is larger than a WebSocket. I did not measure
the delay of NOTIFY on Neon or on Vercel.

**Rails (Action Cable).** On `main`, the gem sends each frame through `CableFanout.deliver`,
which broadcasts to the stream `dovetail:<room>` (`ruby/dovetail-rails/lib/dovetail/rails/cable_fanout.rb:13`).
The channel skips the frames of its own session (`channel.rb:81`). A signal needs a stream for
one session, `dovetail:session:<id>`, that the channel opens when `welcome` has version 2. The
broadcast carries `room`, and the channel of the target sends the frame only when the session
has joined `room`. A broadcast with a `to` filter on the room stream is the other way. It
calls the filter of each member for each signal, so I did not choose it. The Ruby server has no
frame limiter, so the signal limiter is a new part of the gem. Action Cable runs the actions on
a pool, so the client numbers its frames (`channel.rb`, `ordered`) and the order of the frames of
one sender is kept. The delay and the order across processes are those of the pub/sub adapter
of the app (Redis, or a database adapter). I did not measure them. The plan names Rails
(Action Cable) only. The Rack endpoints of the other branch are a second Rails path, and they
need the same `deliver_to`.

**Django (Channels).** The Django server is on the branch `origin/claude/transports-everywhere`.
The signal path depends on that branch, so WI-C6 for Django starts after it is merged. The
server core is `dovetail-sync` (`python/dovetail-sync/src/dovetail_sync/server.py`, `_dispatch`
at line 381, `_hello` at line 411). It uses `fanout.deliver(room, message, exclude)`. With more
than one process, `dovetail-django` sends through a channel layer
(`python/dovetail-django/src/dovetail_django/layer.py:88`, `group_send`). A signal needs a group
for each session, with `group_add` when the session negotiates version 2, and the same room check
at the receiver. The layer keeps a limited number of messages for each channel. The README of
`dovetail-django` asks for a capacity of 1000 or more. A message over the capacity is lost,
which the call core must tolerate. I did not verify the order of the messages of `channels_redis`
across two groups. There is no frame limiter in the Python server, so the signal limiter is new.

**Paths that do not carry signals in the first version.** These do not:

- **PartyKit, Hocuspocus, Liveblocks, Supabase and Neon.** Their packages use the provider or
  the client of the vendor for documents and presence (`packages/partykit/src/index.ts`,
  `packages/hocuspocus/src/index.ts`, `packages/liveblocks/src/index.ts`,
  `packages/supabase/src/index.ts`). They do not speak the Dovetail frames. The Neon package
  supports no kind (`packages/neon/src/index.ts`).
- **A PartyKit party that speaks the Dovetail protocol.** `PartySocketTransport` is a client
  for such a party (`packages/partykit/src/transport.ts`). Its server is the code of the app, not
  Dovetail code, so it carries a signal only if the app implements version 2.
- **Any server that does not pass the new conformance cases.**

The in-page server (`inPageServer()`) and `FakeHub` use the Node server code and the `Transport`
interface, so they carry signals when `signals` is on. Tests in one page use them.

### 3. The call core

**The package.** The name is `@dovetail-ts/call`. It is a plain TypeScript package. It has no UI
and no Ember code. It depends on `@dovetail-ts/core` (for `Connection`), on
`@dovetail-ts/protocol` and on `@switchyard-ts/core`, with the range that `core` uses
(`packages/core/package.json:43`). A new package changes `tsconfig.json` in the root, which is a
shared file (`AGENTS.md`). ADR 0028 chose an entry of an existing package for this reason. The
maintainer must agree to the package. If the maintainer does not agree, the fallback is an
entry `@dovetail-ts/core/call`, with a new export in `packages/core/package.json` and a new
entry in `packages/core/tsup.config.ts`. Neither file is a shared file. The code is the same.

**What is in Dovetail:**

- `PeerLink`: one `RTCPeerConnection` with the perfect negotiation pattern. The peer with the
  lower `peer` id is polite. It uses `signal` frames for offers, answers and candidates, with an
  `id` and a send again after `rate-limited`.
- `Call`: a Switchyard statechart for one call, with the states `lobby`, `joining`,
  `connected`, `reconnecting` and `left`. `reconnecting` covers a drop of the WebSocket (the
  media can stay) and a failed ICE connection (an ICE restart).
- The tracks: audio, video and screen, with `addTrack`, `removeTrack`, mute and replace.
- `MeshTransport`: one `PeerLink` for each other peer, up to 4 people. It refuses a fifth peer
  with a clear error, so the app can move the meeting to LiveKit.
- `CallTransport`: the interface that a transport implements. It has `join`, `leave`,
  `publish(track)`, `unpublish(track)`, the events `peerJoined`, `peerLeft` and `trackAdded`, and
  `state`. `MeshTransport` implements it.
- The use of `welcome.iceServers`. The core reads `connection.iceServers` (a new field next to
  `Connection.session`) and gives it to each `RTCPeerConnection`.

**What is in Inlay:** every UI part, the device pickers, the layout, the meeting rooms and the
`CallTransport` for LiveKit (with `livekit-client` as its dependency, and the TURN service of
DEC-10). Dovetail has no LiveKit code and no LiveKit dependency. The core has no media server
and no recording.

**No Google.** The package has no STUN or TURN address. The ICE servers come only from the
server of the host. A call with no ICE server works only where the peers can reach each
other, and the core shows that in its state, not as a hidden default. The package makes no
request to a Google host. A test checks that the source has no Google host name.

**The core of one browser.** Chrome uses code of Google for WebRTC. That is the browser and
not a service (DEC-7). The ADR needs no more on this.

### 4. The trust of data channels

**The problem.** A peer-to-peer message skips every check of the server. The check of
`validateUpdate` is one of them. These are the others:

- `authorize(..., 'write')` on each update (ADR 0024). A user with the join right only, a
  viewer, could send edits.
- `maxDocBytes` and `too-large` (`packages/server/src/stores.ts:26`). A peer-to-peer update that
  the server refuses to store stays on the peers, and is lost when they leave.
- `authorizeAwareness` and the stamp of `state.user.id` (`server.ts:824-836`). A peer could
  claim the user id of another person in its awareness.

**Can an applied CRDT update be rolled back?** The `DocEngine` interface has no such method
(`packages/crdt/src/engine.ts`). `restore` of the versions makes a new state and does not remove
history (`packages/crdt-yjs/src/index.ts:292`). From my knowledge of the libraries, and not
from a test I ran:

- **Yjs.** There is no removal of an applied update. `UndoManager` writes an inverse update for
  the changes of the origins that it tracks. That update is new history that the other peers
  must also get. The other way is to build a new `Y.Doc` from the server state and drop the old
  one.
- **Loro.** There is no removal of an applied change. A checkout moves to an old state for
  reading, and a revert writes new operations. ADR 0014 says that undo in Loro also removes the
  text of peers that came later.
- **Automerge.** There is no removal of an applied change. A new document can be made from the
  list of changes without the rejected one, if the code removes also each change that depends
  on it.

For all three engines, a rollback is "build the document again from the server state". It
removes the rejected update, and it also removes each local edit that built on it. A peer that
applied a bad update A and then made an edit B on top of it cannot keep B. B has a dependency
on A that the server never had. This is a loss of the edit of a person, and I do not accept it
as the normal result. FR-C4 also has no path in the protocol today: a refused `doc-update` gets
an `error` with no `ref` for the sender only (`server.ts:253`, `:618`), and the other peers get
nothing. A rollback needs a new frame to tell each peer which update the server refused.

**Options.**

- **A. Server authority with optimistic peer delivery and rollback** (the proposal of the plan).
  A peer sends each update on the channel and to the server. A peer that gets it applies it at
  once. If the server refuses it, each peer rebuilds its document. It gives the lowest delay,
  and it is the only option that fully matches DEC-11. But it needs a new "refused" frame, an
  update log on each peer, and the rebuild above, which loses the dependent edits. It also shows
  a refused edit to the other users for one round trip to the server. It does not stop the
  `'write'` and size gaps unless the server also tells each peer who may write.
- **B. Peers share awareness only, and never document updates.** Document updates go through
  the server as today. The channel carries presence (cursors and typing), which the server
  already treats as short-lived and not stored. All checks of documents stay. It needs no
  rollback. It loses only the direct delivery of documents.
- **C. Peers share document updates only in a room with no `validateUpdate`.** It removes the
  `validateUpdate` problem and none of the other gaps (`'write'`, size). A host can not
  describe "all members may write" to the server, so the server has no way to enforce it.
- **D. Peers hold a direct update until the server confirms it.** Each peer sends the update on
  both paths. A receiver applies the direct copy only after the server sends a short
  confirmation. No refused update is applied, so no rollback. But the confirmation comes from
  the server at the same time as the relay, so the direct copy gives no gain.

**Decision.** Option B in the first version. In detail:

- The data channel transport is an option for each room, and its default is off. The host
  decides on the server with `signals`, because a channel needs signals to start. The app also
  turns the channel on in the client for the room.
- A channel carries only awareness states. A document update never goes on a channel. A
  `doc-update` and a `doc-sync` always go through the server, with its checks, as today.
- The server stays the source of the identity. A peer keeps sending its awareness state to the
  server, at the rate of the existing renewal (`awareness-link.ts`, 15 s), so the server stamps
  `user.id`. A receiver of a channel state sets `state.user.id` to the id that it learned from
  the awareness that the server relayed for the same session, and it ignores a state from a
  session that it does not know yet. A channel state is thus never trusted for the identity.
- The fallback for FR-C3 is simple. A channel state is lost when the channel drops. The next
  server state replaces it, and no document update is lost, because none used the channel.
- FR-C4 does not apply, because no document update goes on a channel. **WI-C5 is not needed.**
  It is made unneeded and not postponed.

**The narrow case for documents.** Option A or C can come later for a room where all of these
are true, and it needs a new ADR:

1. The host sets a room flag on the server, and the server tells each peer.
2. The room has no `validateUpdate` and no limit of size that can refuse an update that a peer
   already applied.
3. The host states that each member of the room has the `'write'` right.
4. Each update goes on both paths. The CRDTs merge an update that comes twice, so this needs no
   dedupe code. I did not run a test of this on the three engines.

This narrows DEC-11 and the requirements FR-C2, FR-C3 and FR-C4 for documents. The maintainer
must agree. If the maintainer wants documents on channels in the first version, option A is the
choice, and WI-C5 must be done: it needs the "refused" frame, the update log and the rebuild.
I do not recommend it before a design for the loss of dependent edits exists.

## Alternatives

- **An optional capability field in `hello` and `welcome`, with version 1.** An old server
  ignores `hello` fields, and `welcome` fields pass the parser, so this works. I did not choose
  it. It adds a second way to negotiate. It also goes against the rule of `docs/protocol.md`,
  which says that a new frame type is a new version. The version path reuses `negotiateVersion`.
- **A new error code for a missing target.** It needs a new version by the rule of
  `messages.ts:55`, and the server cannot know the target on a bus.
- **A broadcast signal (`to` is empty).** It helps a new peer to find the others. Awareness
  already does this, and a broadcast adds fan-out and a way to flood a room.
- **A request frame for the ICE servers.** A second new frame. `welcome` carries the same data
  with no new frame.
- **An HTTP route for TURN credentials**, as `GET /notifications` has. It does not exist on
  Action Cable, and it needs a second auth path.
- **WebRTC code in `@dovetail-ts/core`.** It adds `RTCPeerConnection` types and code to each app
  that does not use calls. A separate package, or an entry that tree-shakes, avoids this.

## Consequences

- No existing client or server changes behavior (NFR-C1). A server with `signals` off speaks
  version 1 only. A new client with an old server gets version 1. An old client gets version 1
  from each server.
- `SUPPORTED_VERSIONS` becomes `[1, 2]` in the TypeScript package and in the Ruby gem and
  the Python server. `docs/plan.md` says that its additions keep version 1. This one does not,
  and WI-C2 must fix that text and the first lines of `docs/protocol.md`.
- Each server needs the signal limiter. The Node server has `maxMessagesPerSecond`, but the Ruby
  gem and the Python server have no limiter, so they get a new one, only for signals.
- The first version has no direct delivery of document updates. A call has the delay of the
  server for the document, and a low delay for presence.
- A new package changes a shared file, so it needs the agreement of the maintainer. The
  fallback is a `core/call` entry.
- Switchyard is already a dependency of `core`. A new package must declare it, and that change
  to `pnpm-lock.yaml` also needs the agreement of the maintainer.
- The Django path waits for the merge of `origin/claude/transports-everywhere`. That branch and
  other branches use the ADR numbers 0029 to 0032. This ADR has the number 0033 to avoid a
  clash. The maintainer can change the number.
- A signal that a server drops (no target, a lost NOTIFY, a full channel) costs a timeout in the
  call core. The core must send an offer again and must be able to restart ICE.
- The peer id changes at each reconnect. The `peer` id in `data` is part of the call core, and
  a bug in it can break a call at a reconnect.

## What does not change

- The frames of version 1, and their fields and rules. A version 1 session works as before.
- The checks for documents: `authorize`, `validateUpdate` and `maxDocBytes` run for each
  document update, as today.
- The Dovetail packages that have nothing to do with calls: the store, the queue, the CRDT
  engines, the notification inbox. `@dovetail-ts/core` gets only `Connection.iceServers`.
- The adapters of the other vendors, which carry no signals.
- The server stays the owner of the saved copy of each document.

## Tests

- **Protocol (Vitest).** Cases for `parseMessage` with `signal` and with `welcome.iceServers`.
  The test comes first and fails, then the code.
- **Conformance.** The cases of point 1 run against the Node server, the Rails gem and the
  Django server, with the suite that exists (`packages/conformance/suite`). A server that
  fails a case does not carry signals. A case checks that a session of version 1 gets no signal.
- **Unit tests of the core.** The statechart, the negotiation and the glare case (both peers
  send an offer) run with a fake `RTCPeerConnection` and `FakeHub`
  (`packages/test-support/src/fake-transport.ts`). They need no browser.
- **One page, real WebRTC.** The Ember tests of `test-app` run in headless Chrome (`testem.cjs`).
  Two `RTCPeerConnection` in one page and two `Connection` objects on `inPageServer()` can
  connect. Fake media can come from `canvas.captureStream()` and a Web Audio destination, which
  need no device. I did not run this in headless Chrome.
- **Two browsers.** NFR-C2 asks for two browsers. `inPageServer()` cannot serve two browser
  processes, so the test uses a real Node server and two browser contexts, with the Chrome flags
  `--use-fake-device-for-media-stream` and `--use-fake-ui-for-media-stream`. I did not run
  these flags in this repo. Two things need the maintainer: the flags are in `testem.cjs`, which
  is a shared file, and the repo has no Playwright dependency (I found none in `package.json`).
  The test can be a Node script that uses Playwright as a library, outside `pnpm gate`, until
  the maintainer decides.
- **Networks.** A test on one machine does not show a failure between two networks. The plan
  names this risk (WI-B8). A call between two real networks stays a manual check.
- **Presence.** Two peers on a channel show a state that arrives with no server relay. A test
  that a channel state with a false `user.id` is replaced, and one that it is ignored from an
  unknown session.

## How this decision is confirmed

1. The maintainer accepts the ADR, in particular the narrowing of DEC-11 (point 4), the new
   package, and the number 0033.
2. WI-C2 ends when all the cases of point 1 pass on the Node server, and `pnpm gate` passes.
3. WI-C3 ends when a 2-person call in the test app passes the tests above, and the size and
   rate defaults have a measured basis.
4. WI-C6 ends when the Rails and Vercel paths pass the conformance cases, and the Django path
   passes them after its merge. Each other adapter gets a line in the guide: it carries no
   signals.
5. If a measure shows that the defaults of size or rate are wrong, this ADR is changed first.

## Not verified

- The size of a real offer from Chrome for a call of 4 people. The default of 16 384 bytes is
  a choice, not a measure.
- The delay of NOTIFY on Neon or Vercel, the delay of Action Cable adapters, and the order and
  the drops of `channels_redis` for group messages.
- The behavior of coturn when a TURN allocation is renewed after the credentials expire.
- That headless Chrome in `testem.cjs` runs two peer connections with canvas and Web Audio
  tracks, and that two browser contexts with the fake-media flags connect.
- That each CRDT engine merges a duplicate update with no side effect. This is how I know the
  libraries, and I did not run it here. The rollback statements about Yjs, Loro and Automerge
  have the same basis.
- The Inlay demo relay. Its code is in the Inlay repo, which I did not read. I know it only
  through ADR 0028 and the plan.
- The Django and Rack code is on a branch that is not in `main`. I read it there, and I did
  not run it.

## Addendum: the decisions of WI-C1 for the build (2026-12-12)

Status: proposed. The maintainer asked for the plan to be done, and is not available to review
this ADR now. The branch `claude/webrtc` builds WI-C2 and WI-C3 on the decisions above, with
the decisions below where the text above leaves a choice open. The maintainer can change each of
them at the review.

### The number

This addendum extends ADR 0033 and gets no new number. The facts:

- `main` has ADRs up to 0031.
- 0032 is in use on two branches (`0032-record-documents` on `feat/joe/dovetail-2-plans`, and
  `0032-each-server-each-transport` on `feat/joe/transports-everywhere`). The Inlay master plan
  also keeps 0032 for its short ADR (work item D2) and 0033 for "sheets on a CRDT" (D5).
- 0033 is this ADR, on `docs/joe/adr-webrtc`. 0033 to 0037 are also in use on `claude/modules`.

Thus the number 0033 has a clash with the Inlay plan (D5) and with `claude/modules`. The
maintainer must choose the final numbers at the merge. 0038 is the first number that no branch
uses.

### 1. The signal frame

The frame, the version rule, FR-C1, the auth rule and the error codes are as in point 1. These
are the details:

- The client frame is `{ type, id, room, to, data }`. The server frame is
  `{ type, room, from, user?, data }`. `user` is there only when the session has a user.
- `parseMessage` accepts `signal` from both sides. `id`, `to`, `from` are optional names, `room`
  is a name, and `data` is a JSON object. The server refuses a client frame with no `id` or no
  `to` with `invalid-message`.
- A session of version 1 that sends `signal` gets `invalid-message`. The parser of a server
  accepts the frame, so the error has the `ref`.
- The server checks in this order: the session has joined the room (`not-joined`); the size of
  `data` (`too-large`); the rate (`rate-limited`); the `signals` option (`forbidden`); the target
  (a silent drop). The cheap checks come first, so a flood does not call the host hook.
- The limits are two new fields of `ServerLimits`: `maxSignalBytes` (16 384) and
  `maxSignalsPerSecond` (20, with a burst of 60, `signalBurst`).
- The server does not acknowledge a signal that it relays. Only a refusal has an answer.
- A signal goes on the bus when its target is not a member of the room on the server of the
  sender (WI-C6, point 6). Before WI-C6, a server with a bus dropped such a signal.

### 2. The client

- `Connection.signal(room, to, data)` sends a signal, and gives its request id. It throws a
  `NetworkError` when the connection is not open, and a `ProtocolError` with the code
  `unsupported-version` when the session has version 1.
- `Connection.canSignal` is true when the session has version 2.
- `Connection.iceServers` holds `welcome.iceServers`, or undefined.
- A client gets each signal with `connection.onMessage('signal', listener)`.
- An `error` with the `ref` of a recent signal does not change `Connection.error`. It goes to
  the `error` listeners, as each error does.
- `PROTOCOL_VERSION` stays 1. It is the version that each server speaks, and the Ruby gem has
  the same constant (`ruby/dovetail/spec/dovetail_spec.rb` checks that the two are equal).
  `SUPPORTED_VERSIONS` becomes `[1, 2]`.

### 3. TURN credentials

The server gets a helper, `turnCredentials({ secret, urls, user, ttlSeconds, now })`, for the
`iceServers` hook. It makes time-limited credentials in the format of the TURN REST API (the
format of coturn with `use-auth-secret`): the user name is `<expiry>:<user id>`, and the
credential is the base64 of the HMAC-SHA1 of the user name with the shared secret. The expiry
is in Unix seconds. The default lifetime is 86 400 seconds, because a call must not outlive its
credentials. The helper uses Web Crypto, so it needs no dependency. Dovetail runs no TURN
server, and the helper names no host. A separate HTTP route is not added, for the reason in the
alternatives above.

### 4. The call core: `@dovetail-ts/call`

A new plain TypeScript package. Its dependencies are `@dovetail-ts/core`,
`@dovetail-ts/protocol` and `@switchyard-ts/core`, which the workspace already has. It has no
new third-party dependency. The new package needs one reference in the root `tsconfig.json`
and its importer in `pnpm-lock.yaml` (from `pnpm install`).

- **`Signaling`.** The interface of the signal path: `send(to, data)` and
  `subscribe(listener)`. `connectionSignaling(connection, room)` implements it on a
  `Connection`.
- **`Roster`.** The interface of the peers of a call: each entry has the `session` (the address
  of the signal) and the `peer` id (the identity that stays across reconnects).
  `presenceRoster(presence, { call, peer })` implements it on a `PresenceRoom`: it puts
  `{ call: { id, peer } }` in the awareness of the client, and lists the peers with the same
  call id.
- **`PeerLink`.** One `RTCPeerConnection` with the perfect negotiation pattern. The peer with
  the lower `peer` id is polite. Each link opens a negotiated data channel (`id` 0) at the
  start, so that both sides negotiate also with no track. A failed ICE connection calls
  `restartIce()`. The link takes a factory for the `RTCPeerConnection`, so the tests give a fake.
- **The signal data.** `{ call, from, to, description?, candidate?, media? }`. `call` is the
  call id, `from` and `to` are peer ids. `media` maps the stream id of each published track to
  its kind, so a receiver can tell a screen from a camera.
- **`MeshTransport`.** It implements `CallTransport`. It makes one `PeerLink` for each peer in
  the roster, up to `maxPeers` (default 4, DEC-4). A roster with more peers puts the transport
  in the state `full`, so that the app can move the meeting to LiveKit.
- **`CallMachine`.** The Switchyard statechart of one call: `lobby`, `joining`, `connected`,
  `reconnecting`, `left`. `connected` means that each link is connected, or that the call has no
  other peer. `reconnecting` means that a link lost its connection, or that the signal path
  closed.
- **`Call`.** The object that an app uses: the machine, the transport, and the tracks.
  `publish(kind, track)`, `unpublish(kind)`, `replace(kind, track)`, `mute(kind, muted)`, and the
  remote tracks with their peer and kind. The kinds are `audio`, `video` and `screen`.
- **ICE servers.** The option `iceServers` of the transport, or `connection.iceServers`. There
  is no default. With no ICE server, WebRTC uses host candidates only, which is enough on one
  machine or one network.

### 5. The data channels

Option B of point 4 stays. This addendum makes no change to it. The brief of this work asked
for a choice between two rules for a refused update: "apply a direct update only after the
server acks it" (option D above), and "apply it at once and roll back on a refusal" (option A
above). Option D gives no gain in delay, and option A loses the edits that a person made on top
of the refused update. With option B, no document update goes on a channel, so no peer applies
an update that the server did not check, and no rollback is necessary (FR-C4 does not apply).
WI-C5 is thus not needed. WI-C4 is "presence on a channel", with the server as the source of
identity, as point 4 says. Point 5a gives its design.

### 5a. Presence on the data channels (WI-C4, added 2026-12-12)

Status: proposed. This builds option B of point 4.

- `ChannelPresence` of `@dovetail-ts/call` sends the local awareness state of the room on the
  data channel of each link (`dovetail`, id 0), at each change and when a channel opens. The
  message is `{ "t": "awareness", "seq": n, "state": { … } }`.
- It is off by default. An app turns it on for one call with `meshCall({ channelPresence: true })`.
  The host still decides on the server with `signals`, because a channel needs signals to start.
- Each peer still sends each state to the server (`linkAwareness`). The server path does not
  change, so the server keeps the authority, and a closed channel loses no state (FR-C3).
- A receiver applies a channel state only from a session that the server has shown in awareness.
  It sets `state.user.id` to the user id of the server state of that session, or removes the id
  when the server state has none. It ignores a message that is not valid, larger than 64 KiB, or
  older than the last `seq` of the peer. The state passes the checks of `parseMessage`.
- A late server copy of an older channel state does not replace a newer channel state. Each
  other server state (a new state, a removal, a state that the server changed) wins, and clears
  the channel history of that session.
- A channel state does not pass `authorizeAwareness` of the server. A room where the server
  changes awareness states must not turn on channel presence.
- No document update goes on a channel. WI-C5 stays not needed.

The tests: unit tests on the fake peer connection (with fake data channels), an integration
test on `FakeHub` with a real server (the channel delivers a state before the server relay; a
closed channel falls back to the server), and the two-browser test, which sets a presence field
over the channel, closes the channel, and sees the next field come through the server.

### 6. The adapters that carry signals

Only the Node server carries signals: the WebSocket endpoint, the SSE routes, `inPageServer()`
and `FakeHub`, on one server or on more servers with a bus. WI-C6 (added 2026-12-12) adds the
Node part of the bus:

- `BusMessage` has the type `signal`, with `server`, `room`, `from`, `to`, `user` (when the
  sender has a user) and `data`.
- The server of the sender makes all the checks of point 1: the version, the join, the size, the
  rate and the `signals` option. A signal that it refuses does not go on the bus.
- When the target is a member of the room on the server of the sender, that server gives the
  signal, and the bus does not carry it. Otherwise the signal goes on the bus, because the server
  cannot know if the target is on another server.
- The server that gets a `signal` from the bus checks the frame with `parseMessage`. It gives the
  frame only to a session of version 2 that is a member of that room. Otherwise it drops the
  frame and tells no one. A frame that is not valid goes to `onError`. A server without the
  `signals` option drops each signal of the bus. It does not call the `signals` hook again.
- `PostgresServerBus` needs no change. A signal over `maxPayload` goes through the table, as a
  large doc update does. A signal costs one NOTIFY to each server, also when the target is on no
  server.
- Update all the servers of an app before you turn `signals` on. A server of an older release
  sends a `signal` of the bus to `onError` and drops it.

The tests: two servers on `MemoryServerBus` (`packages/server/tests/signal-bus.test.ts`), and two
servers on `PostgresServerBus` with PGlite and a signal over `maxPayload`. The conformance cases
did not change, because the wire protocol did not change.

The Rails gem, the Django server and the adapters of the other vendors (Hocuspocus, Liveblocks,
PartyKit, Supabase, Neon and the others) do not change in this branch. They speak version 1
only. A call on them goes to the state `left` at `join()`, with the `error` `CALLS_UNAVAILABLE`
("calls are not available on this server"). The Rails path and the Django path of the plan wait for the maintainer.

### Measures of WI-C3

The end-to-end test (two Chromium browsers, fake camera and microphone, one data channel, host
candidates only) sends 5 to 7 signals for each peer. The largest `data` is about 6 300 bytes (an
offer with one audio track, one video track and the data channel). This is below the default
`maxSignalBytes` of 16 384. A screen track adds one more media section. A call of 4 people was
not measured: the mesh sends one offer for each other peer, so the size of one signal does not
grow with the number of people. The rate of a call start stays far below 20 signals each second.

### Tests in this branch

- Protocol, server and client unit tests (Vitest) for the frame, FR-C1 and the limits.
- Conformance cases for the signal frame, on the Node server over WebSocket and SSE. They are a
  separate list, `signalCases()`, so the run against the Rails gem stays as it is.
- Unit tests of the call core with a fake `RTCPeerConnection` that models offer, answer and
  glare.
- An end-to-end test with two Chromium pages, a local Node server and fake media, as a Node
  script outside `pnpm gate` (see "Tests" above: the repo has no Playwright dependency).
