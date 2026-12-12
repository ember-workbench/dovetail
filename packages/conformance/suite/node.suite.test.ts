// The conformance cases against the Node server, over WebSocket, SSE and Socket.IO.
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { Server } from 'socket.io'
import { listen } from '../../server/src/index.ts'
import type { Listening } from '../../server/src/index.ts'
import { attachSocketIo, minBufferSize } from '../../server/src/socketio.ts'
import { SseTransport } from '../../transport-sse/src/index.ts'
import { SocketIoTransport } from '../../transport-socketio/src/index.ts'
import { WebSocketTransport } from '../../transport-ws/src/index.ts'
import { conformanceCases, runCase, transportWire } from '../src/index.ts'
import { fixtureServer } from './fixture.ts'

let listening: Listening
/** A second HTTP server with Socket.IO, on the same Dovetail server (ADR 0032). */
let io: Server
let ioUrl: string
beforeAll(async () => {
  const server = fixtureServer()
  listening = await listen(server, { port: 0 })
  const http = createServer()
  io = new Server(http, { maxHttpBufferSize: minBufferSize(server) })
  attachSocketIo(server, io)
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  ioUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
})
afterAll(async () => {
  await new Promise<void>(resolve => io.close(() => resolve()))
  await listening.close()
})

describe('the Node server over WebSocket', () => {
  for (const c of conformanceCases()) {
    it(`${c.id}: ${c.title}`, () =>
      runCase(c, () =>
        transportWire(new WebSocketTransport({ url: `${listening.url.replace('http', 'ws')}/ws` })),
      ))
  }
})

describe('the Node server over SSE', () => {
  for (const c of conformanceCases()) {
    it(`${c.id}: ${c.title}`, () =>
      runCase(c, () => transportWire(new SseTransport({ url: `${listening.url}/sse` }))))
  }
})

for (const transports of [['websocket'], ['polling']] as const) {
  describe(`the Node server over Socket.IO (${transports[0]})`, () => {
    for (const c of conformanceCases()) {
      it(`${c.id}: ${c.title}`, () =>
        runCase(c, () =>
          transportWire(new SocketIoTransport({ url: ioUrl, transports: [...transports] })),
        ))
    }
  })
}
