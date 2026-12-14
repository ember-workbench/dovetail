# Calls

`@dovetail-ts/call` adds audio and video calls to a room, with WebRTC. Each person has a peer
connection to each other person (a mesh), for up to 4 people. The media goes from browser to
browser, or through your TURN server. The Dovetail server carries only the `signal` frames that
start each connection: the offers, the answers and the ICE candidates. It does not store them,
and it does not see the media.

The package has no UI, no media server and no default STUN or TURN server. It is not released
yet. Read ADR 0033 for the decisions.

## Turn on signals

A server carries signals only when you give it the `signals` option. Then it speaks protocol
version 2. Without the option, it speaks version 1, and nothing changes for your clients.

`signals` is `true`, or a function of the user and the room. Only `true` allows. The server
calls the function for each signal, after its own checks, so keep it fast. `iceServers` is a
function of the user. The server sends its result in the `welcome` of each version 2 client.

```ts
const server = createDovetailServer({
  authenticate,
  signals: (user, room) => user !== null && room.startsWith('meet:'),
  iceServers: async user => [
    await turnCredentials({
      secret: turnSecret,
      urls: ['turn:turn.example.com:3478', 'turns:turn.example.com:5349'],
      user: user?.id,
    }),
  ],
})
```

`createDovetailServer` and `turnCredentials` come from `@dovetail-ts/server`.

The server checks each signal in this order. The first check that fails sends an `error` with
the `ref` of the signal:

| Check                                                                          | Error code        |
| ------------------------------------------------------------------------------ | ----------------- |
| The session speaks version 2, and the signal has a `to`.                       | `invalid-message` |
| The sender joined the room.                                                    | `not-joined`      |
| The `data` is not larger than `maxSignalBytes` (16 384).                       | `too-large`       |
| The sender sends not more than `maxSignalsPerSecond` (20, with a burst of 60). | `rate-limited`    |
| The `signals` option allows the user in the room.                              | `forbidden`       |

Then the server gives the signal to the target, with `from` (the session of the sender) and
`user` (the user id of the sender). The server sets these two fields, not the client. When the
target is not a member of the room, the server drops the signal and sends no error, so a peer
cannot find which sessions exist.

## ICE servers and TURN credentials

A peer connection needs ICE servers to connect through NAT and firewalls. Dovetail gives no
default, and its code names no public STUN host. Give your own servers with `iceServers`. The
client reads them from the `welcome` (`connection.iceServers`), and `meshCall` uses them.

`turnCredentials({ secret, urls, user, ttlSeconds })` makes one ICE server with time-limited
credentials, as the TURN REST API of coturn expects (`use-auth-secret` and
`static-auth-secret`):

- The `username` is `<expiry>:<user>`. The expiry is in Unix seconds, `ttlSeconds` (default
  86 400) after now.
- The `credential` is the base64 HMAC-SHA1 of the username, with the shared secret.
- It uses Web Crypto, so it runs in Node, in a browser and in an edge function.

Keep the secret on the server. Without a TURN server, two people behind strict NATs cannot
connect. A TURN server on your own host also hides the IP address of each person from the other
people.

## Start a call

`meshCall` makes a `Call` on a `Connection` and a `PresenceRoom` of `@dovetail-ts/core`. The
presence of the room is the roster of the call: each person in the call adds a `call` field to
its awareness state.

```ts
const presence = new PresenceRoom({ connection, room: 'meet:42', user })
const call = meshCall({ connection, presence, room: 'meet:42' })

const media = await navigator.mediaDevices.getUserMedia({ audio: true, video: true })
for (const track of media.getTracks())
  call.publish(track.kind === 'audio' ? 'audio' : 'video', track)

call.subscribe(() => render(call.state.value, call.remoteTracks))
call.join()
```

`meshCall` takes these options:

| Option               | Default                 | What it does                                               |
| -------------------- | ----------------------- | ---------------------------------------------------------- |
| `connection`, `room` | (required)              | The connection and the room of the call.                   |
| `presence`           | (required)              | The `PresenceRoom` of the room. It carries the roster.     |
| `call`               | the room                | The id of the call in the room.                            |
| `peer`               | a random UUID           | The peer id of this client.                                |
| `iceServers`         | `connection.iceServers` | A list of ICE servers, or a function that gives one.       |
| `maxPeers`           | 4                       | The people in the call, this person too.                   |
| `leaveGrace`         | `10_000`                | The time to keep the link of a peer that left the roster.  |
| `channelPresence`    | false                   | Sends the presence also on the data channels. Read below.  |
| `clock`, `onError`   | `globalThis`, none      | The timers, and a function that gets each error of a link. |

## The call API

| Member                       | What it does                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------------ |
| `join()`, `leave()`          | Joins or leaves the call. At `leave`, the local tracks stay with the app: stop them. |
| `publish(kind, track)`       | Sends a local track. `kind` is `audio`, `video` or `screen`.                         |
| `replace(kind, track)`       | Puts a new track in place of the track of `kind`, with no new negotiation.           |
| `unpublish(kind)`            | Stops sending the track of `kind`.                                                   |
| `mute(kind, muted)`          | Mutes or unmutes a track. A muted track sends silence or black frames.               |
| `muted(kind)`, `local(kind)` | The mute state and the local track of `kind`.                                        |
| `state`                      | A `CallState`: `lobby`, `joining`, `connected`, `reconnecting` or `left`.            |
| `error`                      | Why the call could not start, or undefined.                                          |
| `peers`                      | The other peers: `peer`, `session` and the `state` of the link.                      |
| `remoteTracks`               | The tracks of the other peers: `peer`, `kind` and `track`.                           |
| `full`                       | True when the room has more people than `maxPeers`.                                  |
| `subscribe(listener)`        | Calls `listener` at each change. Gives a function that stops it.                     |

```ts
call.mute('audio', true)

const screen = await navigator.mediaDevices.getDisplayMedia({ video: true })
const [shared] = screen.getVideoTracks()
if (shared) call.publish('screen', shared)

call.leave()
```

The states:

- `lobby`: before `join()`.
- `joining`: the call waits for its links.
- `connected`: each link is connected.
- `reconnecting`: the connection to the server or a link dropped. The call tries an ICE restart,
  and goes back to `connected` when the links connect again.
- `left`: after `leave()`, or when the server cannot carry calls.

## Four people and `full`

A mesh sends each track to each other person, so the upload grows with each person. `meshCall`
takes up to 4 people (`maxPeers`). When a fifth person joins, `full` is true for each person, and
the links that exist stay. Tell the people, or move the meeting to a media server.

```ts
call.subscribe(() => {
  if (call.full) showMessage('This call has 4 people. Start a new room for more people.')
})
```

`CallTransport` is the interface of the transport. An app can add a transport for a media
server, for example LiveKit.

## Presence on the data channels

Each link has one data channel. With `channelPresence: true`, the call also sends the presence of
the room on these channels, for a lower delay. It is off by default.

```ts
const presence = new PresenceRoom({ connection, room: 'meet:42', user })
const call = meshCall({ connection, presence, room: 'meet:42', channelPresence: true })
```

- Each state still goes to the server. When a channel closes, the next state comes through the
  server, and nothing is lost.
- The server stays the authority of the user id. The call applies a channel state only for a
  session that the server showed. It sets `user.id` from the state that the server relayed.
- The call ignores a channel message that is not valid JSON, that is larger than 64 KiB, or
  that is older than the last one.
- Documents do not go on the channels. Each doc update goes through the server.

**Do not turn on channel presence in a room that has an `authorizeAwareness` hook.** A channel
state does not go through the server, so the hook does not see it. When the hook changes or
refuses a state, the other people can see the state of the channel. Read
[Security](../servers/security.md).

## The servers that carry signals

Only the Node server of `@dovetail-ts/server` carries signals: over WebSocket and SSE, in the
page (`inPageServer()`), and on more servers with a bus.

With a bus, a signal to a session on another server goes on the bus as a `signal` message. The
server of the sender makes all the checks. The server of the target gives the signal only to a
session of version 2 in the room. `PostgresServerBus` carries a large signal through its table.
Update all the servers of an app before you turn `signals` on: a server of an older release
sends a `signal` of the bus to `onError`. Read
[More than one server](../servers/node-server.md#more-than-one-server).

The Rails gem and the hosted adapters speak version 1 only. On them, a call goes to `left` at
`join()`, and its `error` is `CALLS_UNAVAILABLE`:

```ts
if (call.state === CallState.Left && call.error === CALLS_UNAVAILABLE)
  showMessage('Calls are not available on this server.')
```

`meshCall`, `CallState` and `CALLS_UNAVAILABLE` come from `@dovetail-ts/call`.
