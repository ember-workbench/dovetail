// The conformance cases against the Node server, over WebSocket, SSE and Socket.IO.
import { afterAll, beforeAll, describe, it } from 'vitest'
import { listen } from '../../server/src/index.ts'
import type { Listening } from '../../server/src/index.ts'
import { SocketIoTransport } from '../../transport-socketio/src/index.ts'
import { SseTransport } from '../../transport-sse/src/index.ts'
import { WebSocketTransport } from '../../transport-ws/src/index.ts'
import { conformanceCases, runCase, signalCases, transportWire } from '../src/index.ts'
import { fixtureServer } from './fixture.ts'

/** The Node server carries signals (ADR 0033), so it runs the signal cases too. */
const cases = () => [...conformanceCases(), ...signalCases()]

let listening: Listening
beforeAll(async () => {
  listening = await listen(fixtureServer(), { port: 0 })
})
afterAll(() => listening.close())

describe('the Node server over WebSocket', () => {
  for (const c of cases()) {
    it(`${c.id}: ${c.title}`, () =>
      runCase(c, () =>
        transportWire(new WebSocketTransport({ url: `${listening.url.replace('http', 'ws')}/ws` })),
      ))
  }
})

describe('the Node server over SSE', () => {
  for (const c of cases()) {
    it(`${c.id}: ${c.title}`, () =>
      runCase(c, () => transportWire(new SseTransport({ url: `${listening.url}/sse` }))))
  }
})

describe('the Node server over Socket.IO', () => {
  for (const c of conformanceCases()) {
    it(`${c.id}: ${c.title}`, () =>
      runCase(c, () => transportWire(new SocketIoTransport({ url: `${listening.url}/socket.io` }))))
  }
})

describe('the Node server over Socket.IO, on HTTP long-polling alone', () => {
  for (const c of conformanceCases()) {
    it(`${c.id}: ${c.title}`, () =>
      runCase(c, () =>
        transportWire(
          new SocketIoTransport({
            url: `${listening.url}/socket.io`,
            options: { transports: ['polling'] },
          }),
        ),
      ))
  }
})
