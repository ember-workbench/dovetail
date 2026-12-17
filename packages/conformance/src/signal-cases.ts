// The conformance cases of the `signal` frame and `welcome.iceServers` (protocol version 2,
// ADR 0033). They are a separate list: a server that does not carry signals (the Rails gem in
// this release) runs `conformanceCases()` only. The fixture contract is in the README.
import type { ClientName, ConformanceCase, Step } from './cases'

/** The ICE servers that the fixture `iceServers` hook gives. */
export const FIXTURE_ICE_SERVERS = [
  { urls: ['turn:turn.conformance.invalid:3478'], username: '0:fixture', credential: 'fixture' },
]

/** A hello with versions 1 and 2, and its welcome of version 2. */
const hello2 = (client: ClientName, token: string): Step[] => [
  { client, send: { type: 'hello', versions: [1, 2], token } },
  { client, expect: { type: 'welcome', version: 2 } },
]

const hello1 = (client: ClientName, token: string): Step[] => [
  { client, send: { type: 'hello', versions: [1], token } },
  { client, expect: { type: 'welcome', version: 1 } },
]

const join = (client: ClientName, room: string): Step[] => [
  { client, send: { type: 'join', id: `j-${client}`, room } },
  { client, expect: { type: 'ack', ref: `j-${client}` } },
]

/** A ping and its pong: no other message came to the client before the pong. */
const quiet = (client: ClientName): Step[] => [
  { client, send: { type: 'ping', id: `q-${client}` } },
  { client, expect: { type: 'pong', ref: `q-${client}` } },
]

const room = (id: string) => `conformance:${id}`

const signal = (id: string, name: string, to: string, data = { n: 1 }): Step => ({
  send: { type: 'signal', id, room: room(name), to, data },
})

/** The cases, as a new list on each call. */
export function signalCases(): ConformanceCase[] {
  return [
    {
      id: 'welcome-ice-servers',
      title: 'The server gives the ICE servers of its hook in a welcome of version 2',
      steps: [
        { send: { type: 'hello', versions: [1, 2], token: 'guest' } },
        { expect: { type: 'welcome', version: 2, iceServers: FIXTURE_ICE_SERVERS } },
      ],
    },
    {
      id: 'signal-relay',
      title: 'The server relays a signal to the one target, with the sender and its user',
      steps: [
        ...hello2('a', 'u1'),
        ...join('a', room('signal-relay')),
        ...hello2('b', 'u2'),
        ...join('b', room('signal-relay')),
        signal('g1', 'signal-relay', '{{session:b}}', { n: 1 }),
        {
          client: 'b',
          expect: {
            type: 'signal',
            room: room('signal-relay'),
            from: '{{session:a}}',
            user: { id: 'u1' },
            data: { n: 1 },
          },
        },
        ...quiet('a'),
      ],
    },
    {
      id: 'signal-not-joined',
      title: 'The server refuses a signal to a room that the sender did not join (FR-C1)',
      steps: [
        ...hello2('b', 'u2'),
        ...join('b', room('signal-not-joined')),
        ...hello2('a', 'u1'),
        signal('g1', 'signal-not-joined', '{{session:b}}'),
        { expect: { type: 'error', ref: 'g1', code: 'not-joined' } },
        ...quiet('b'),
      ],
    },
    {
      id: 'signal-forbidden',
      title: 'The server refuses a signal when its signals hook says no',
      steps: [
        ...hello2('a', 'u1'),
        ...join('a', room('signal-forbidden')),
        ...hello2('b', 'u2'),
        ...join('b', room('signal-forbidden')),
        signal('g1', 'signal-forbidden', '{{session:b}}'),
        { expect: { type: 'error', ref: 'g1', code: 'forbidden' } },
        ...quiet('b'),
      ],
    },
    {
      id: 'signal-too-large',
      title: 'The server refuses a signal with data over 16 384 bytes',
      steps: [
        ...hello2('a', 'u1'),
        ...join('a', room('signal-too-large')),
        ...hello2('b', 'u2'),
        ...join('b', room('signal-too-large')),
        {
          send: {
            type: 'signal',
            id: 'g1',
            room: room('signal-too-large'),
            to: '{{session:b}}',
            data: { sdp: 'x'.repeat(16_384) },
          },
        },
        { expect: { type: 'error', ref: 'g1', code: 'too-large' } },
        ...quiet('b'),
      ],
    },
    {
      id: 'signal-rate-limited',
      title: 'The server refuses the signals over the burst of 60 with rate-limited',
      steps: [
        ...hello2('a', 'u1'),
        ...join('a', room('signal-rate-limited')),
        // 80 signals to a target that does not exist: the server drops the first 60 silently.
        ...Array.from({ length: 80 }, (_, i) =>
          signal(`g${i + 1}`, 'signal-rate-limited', 's-nobody'),
        ),
        { expect: { type: 'error', code: 'rate-limited' } },
      ],
    },
    {
      id: 'signal-outside-room',
      title: 'The server drops a signal to a peer outside the room, with no error (FR-C1)',
      steps: [
        ...hello2('a', 'u1'),
        ...join('a', room('signal-outside-a')),
        ...hello2('b', 'u2'),
        ...join('b', room('signal-outside-b')),
        signal('g1', 'signal-outside-a', '{{session:b}}'),
        ...quiet('a'),
        ...quiet('b'),
      ],
    },
    {
      id: 'signal-no-target',
      title: 'The server drops a signal to a session that does not exist, with no error',
      steps: [
        ...hello2('a', 'u1'),
        ...join('a', room('signal-no-target')),
        signal('g1', 'signal-no-target', 's-nobody'),
        ...quiet('a'),
      ],
    },
    {
      id: 'signal-version-1',
      title: 'The server sends no signal to a session of version 1',
      steps: [
        ...hello2('a', 'u1'),
        ...join('a', room('signal-version-1')),
        ...hello1('b', 'u2'),
        ...join('b', room('signal-version-1')),
        signal('g1', 'signal-version-1', '{{session:b}}'),
        ...quiet('a'),
        ...quiet('b'),
      ],
    },
    {
      id: 'signal-from-version-1',
      title: 'The server refuses a signal from a session of version 1',
      steps: [
        ...hello1('a', 'u1'),
        ...join('a', room('signal-from-version-1')),
        signal('g1', 'signal-from-version-1', 's-nobody'),
        { expect: { type: 'error', ref: 'g1', code: 'invalid-message' } },
      ],
    },
  ]
}
