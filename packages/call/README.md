# @dovetail-ts/call

The call core of Dovetail (ADR 0033): WebRTC peer connections with the "perfect negotiation"
pattern, a Switchyard statechart for one call, the tracks (audio, video and screen) and the mesh
transport for up to 4 people. It has no UI, no media server and no default STUN or TURN server.

Part of [Dovetail](https://ember-workbench.dev/dovetail/). Not released yet.

## Start a call

The server must turn on signals (`signals` of `createDovetailServer`), so that it speaks protocol
version 2. The call finds the other peers in the presence of the room, and sends its offers,
answers and ICE candidates with the `signal` frame.

Only the Node server (`@dovetail-ts/server`) carries signals: over WebSocket or SSE, in the page,
and on more servers with a bus. The Rails gem, the Django server and the other adapters speak
protocol version 1 only. On them, a call goes to the state `left` at `join()`, and its `error`
is `CALLS_UNAVAILABLE` ("calls are not available on this server").

```ts
import { meshCall } from '@dovetail-ts/call'
import { Connection, PresenceRoom } from '@dovetail-ts/core'

const presence = new PresenceRoom({ connection, room: 'meet:42', user })
const call = meshCall({ connection, presence, room: 'meet:42' })

const media = await navigator.mediaDevices.getUserMedia({ audio: true, video: true })
call.publish('audio', media.getAudioTracks()[0])
call.publish('video', media.getVideoTracks()[0])
call.join()

call.subscribe(() => {
  render(call.state.value, call.remoteTracks) // 'lobby' | 'joining' | 'connected' | ...
})
```

## The API

| Export                                     |                                                                                                                                                                |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `meshCall(options)`                        | A `Call` on a `Connection` and a `PresenceRoom`, with the mesh transport. The ICE servers come from `connection.iceServers` (the `welcome` of the server).     |
| `Call`                                     | `join`, `leave`, `publish(kind, track)`, `replace`, `unpublish`, `mute(kind, muted)`, `muted`, `state`, `error`, `full`, `peers`, `remoteTracks`, `subscribe`. |
| `CallMachine`, `CallState`                 | The statechart: `lobby`, `joining`, `connected`, `reconnecting`, `left`.                                                                                       |
| `CallTransport`                            | The interface of a transport. An app can add one for a media server (LiveKit).                                                                                 |
| `MeshTransport`                            | One peer connection to each other peer, up to `maxPeers` (default 4). With more people, its state is `full`.                                                   |
| `PeerLink`                                 | One `RTCPeerConnection` with perfect negotiation. The peer with the lower peer id is polite.                                                                   |
| `connectionSignaling(connection, room)`    | The `Signaling` of a room on a `Connection`. A signal that gets `rate-limited` goes again once.                                                                |
| `ChannelPresence`, `connectionAwareness`   | The presence of a room on the data channels of the links, with the server as the authority. `meshCall` makes it with `channelPresence: true`.                  |
| `presenceRoster(presence, { call, peer })` | The `Roster` of a call on a `PresenceRoom`: `{ call: { id, peer } }` in the awareness.                                                                         |

The states of a call:

- `lobby`: before `join()`. The other people do not see this client in the call yet.
- `joining`: the signal path or a link is not ready yet.
- `connected`: the signal path works and each link is connected, or the call has no other peer.
- `reconnecting`: the connection to the server dropped, or a link lost its connection. A failed
  ICE connection gets `restartIce()`. A peer that goes from the presence keeps its link for
  `leaveGrace` (10 s), so a reconnect of the peer does not stop its media.
- `left`: after `leave()`, or when the server speaks version 1 (`error` is then
  `calls are not available on this server`).

## Presence on the data channels

`meshCall({ ..., channelPresence: true })` also sends the presence of the room on the data channel
of each link, for a lower delay (WI-C4). It is off by default. Each state still goes to the
server, so the server keeps the authority and a closed channel loses nothing: the next state goes
through the server. A receiver takes a channel state only from a session that the server showed,
with the user id of the server state of that session. Do not turn it on in a room where the server
changes awareness states (`authorizeAwareness`), because a channel state does not pass that hook.
No document update goes on a channel. `call.channelPresence` has the counts `sent`, `applied` and
`ignored`.

## Not Google

The package names no STUN or TURN host, and makes no request to a Google service (DEC-7). With no
ICE server, WebRTC uses host candidates only, which is enough on one machine or one network. The
host gives TURN credentials with the `iceServers` hook of the server and `turnCredentials`.

## Tests

`pnpm test` runs the unit tests: the statechart, the negotiation and the glare case on a fake
`RTCPeerConnection` (`tests/fake-rtc.ts`), and a call on a real Dovetail server with `FakeHub`.

`tests/e2e/two-browsers.e2e.ts` runs a call of two people in two Chromium browsers with fake media
and a local Node server. It is not part of `pnpm gate`, because the repo has no Playwright
dependency. Run it with a Playwright that has Chromium:

```bash
NODE_PATH=$(npm root -g) pnpm --filter @dovetail-ts/call test:e2e
```
