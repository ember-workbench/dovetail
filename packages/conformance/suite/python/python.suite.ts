// The conformance cases against the Python server (`dovetail-sync`), against a Django project
// (`dovetail-django`), against a FastAPI app and against a relay (`dovetail-fastapi`), over
// WebSocket, SSE and Socket.IO (ADR 0032). The last server is a relay with a Django project on a
// WSGI server behind it. The global setup (server.ts) starts the five servers.
import { describe, inject, it } from 'vitest'
import { SocketIoTransport } from '../../../transport-socketio/src/index.ts'
import { SseTransport } from '../../../transport-sse/src/index.ts'
import { WebSocketTransport } from '../../../transport-ws/src/index.ts'
import { conformanceCases, runCase, transportWire } from '../../src/index.ts'

const servers = [
  { name: 'the Python server', url: () => inject('pythonUrl') },
  { name: 'the Django server', url: () => inject('djangoUrl') },
  { name: 'the FastAPI server', url: () => inject('fastapiUrl') },
  { name: 'the FastAPI relay', url: () => inject('relayUrl') },
  { name: 'the relay of a Django project on WSGI', url: () => inject('djangoRelayUrl') },
]

for (const { name, url } of servers) {
  describe(`${name} over WebSocket`, () => {
    for (const c of conformanceCases()) {
      it(`${c.id}: ${c.title}`, () =>
        runCase(c, () =>
          transportWire(new WebSocketTransport({ url: `${url().replace('http', 'ws')}/ws` })),
        ))
    }
  })

  describe(`${name} over SSE`, () => {
    for (const c of conformanceCases()) {
      it(`${c.id}: ${c.title}`, () =>
        runCase(c, () => transportWire(new SseTransport({ url: `${url()}/sse` }))))
    }
  })

  describe(`${name} over Socket.IO`, () => {
    for (const c of conformanceCases()) {
      it(`${c.id}: ${c.title}`, () =>
        runCase(c, () => transportWire(new SocketIoTransport({ url: `${url()}/socket.io` }))))
    }
  })

  describe(`${name} over Socket.IO, on HTTP long-polling alone`, () => {
    for (const c of conformanceCases()) {
      it(`${c.id}: ${c.title}`, () =>
        runCase(c, () =>
          transportWire(
            new SocketIoTransport({
              url: `${url()}/socket.io`,
              options: { transports: ['polling'] },
            }),
          ),
        ))
    }
  })
}
