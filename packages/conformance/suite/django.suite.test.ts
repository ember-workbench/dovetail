// The conformance cases against the Django app, over WebSocket (the Channels consumer) and over
// Socket.IO. The global setup (django-server.ts) starts one app for each run, with Daphne.
import { describe, inject, it } from 'vitest'
import { SocketIoTransport } from '../../transport-socketio/src/index.ts'
import { WebSocketTransport } from '../../transport-ws/src/index.ts'
import { conformanceCases, runCase, transportWire } from '../src/index.ts'

describe('the Django app over WebSocket', () => {
  for (const c of conformanceCases()) {
    it(`${c.id}: ${c.title}`, () =>
      runCase(c, () =>
        transportWire(
          new WebSocketTransport({
            url: `${inject('djangoUrls').websocket.replace('http', 'ws')}/ws/dovetail/`,
          }),
        ),
      ))
  }
})

for (const transports of [['websocket'], ['polling']] as const) {
  describe(`the Django app over Socket.IO (${transports[0]})`, () => {
    for (const c of conformanceCases()) {
      it(`${c.id}: ${c.title}`, () =>
        runCase(c, () =>
          transportWire(
            new SocketIoTransport({
              url: inject('djangoUrls')[`socketio-${transports[0]}`],
              transports: [...transports],
            }),
          ),
        ))
    }
  })
}
