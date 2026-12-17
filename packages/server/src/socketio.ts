// The Socket.IO endpoint (ADR 0032). Each protocol frame is the string argument of a `frame`
// event, both ways. Socket.IO has no close codes, so a `close` event carries the code and the
// reason before a disconnect.
import type { Server as HttpServer } from 'node:http'
import { Server } from 'socket.io'
import type { ServerOptions } from 'socket.io'
import type { DovetailServer, User } from './server'
import { TextSocket } from './socket'

/** The Socket.IO server options that a host can set. The endpoint sets the others. */
export type SocketIoServerOptions = Partial<
  Omit<ServerOptions, 'path' | 'serveClient' | 'maxHttpBufferSize'>
>

export interface AttachSocketIoOptions {
  /** The path of the endpoint. Default `/socket.io`. */
  path?: string
  /** More Socket.IO server options, as `cors` or `transports`. */
  io?: SocketIoServerOptions
}

/** The `close` event of the wire: the code and the reason of the disconnect that comes next. */
function closeEvent(data: unknown): { code: number; reason: string } | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const { code, reason } = data as { code?: unknown; reason?: unknown }
  if (typeof code !== 'number' || !Number.isInteger(code)) return undefined
  return { code, reason: typeof reason === 'string' ? reason.slice(0, 123) : '' }
}

/**
 * Adds the Socket.IO endpoint of `server` to a Node HTTP server. `listen` and `nodeServer` call
 * it. Call it yourself for your own HTTP server. The Socket.IO server that it gives stops with
 * `disconnectSockets(true)` and `engine.close()`.
 */
export function attachSocketIo<U extends User>(
  http: HttpServer,
  server: DovetailServer<U>,
  options: AttachSocketIoOptions = {},
): Server {
  const io = new Server(http, {
    pingInterval: server.limits.pingMs,
    ...options.io,
    path: options.path ?? '/socket.io',
    serveClient: false,
    // Engine.IO refuses a larger packet, so a frame over the limit closes the connection.
    maxHttpBufferSize: server.limits.maxMessageBytes,
  })
  io.use((_socket, next) => {
    if (server.connections >= server.limits.maxConnections) {
      return next(new Error('too many connections'))
    }
    next()
  })
  io.on('connection', wire => {
    let clientClose: { code: number; reason: string } | undefined
    // The bytes that wait in the Engine.IO buffer: its `drain` event tells that they went.
    let buffered = 0
    wire.conn.on('drain', () => (buffered = 0))
    const socket = new TextSocket(
      {
        send: text => {
          buffered += text.length
          wire.emit('frame', text)
        },
        close: (code, reason) => {
          wire.emit('close', { code, reason })
          wire.disconnect(true)
        },
        buffered: () => buffered,
      },
      server.limits,
    )
    // A frame that is not a string is not JSON text, so it gets an `invalid-message` error.
    wire.on('frame', (data: unknown) => socket.receive(typeof data === 'string' ? data : ''))
    wire.on('close', (data: unknown) => (clientClose = closeEvent(data)))
    wire.on('disconnect', () =>
      socket.closed(
        clientClose
          ? { ...clientClose, wasClean: true }
          : { code: 1006, reason: 'the socket closed', wasClean: false },
      ),
    )
    server.accept(socket)
  })
  return io
}
