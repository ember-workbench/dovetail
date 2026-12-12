// The Socket.IO entry of the Node server (ADR 0032). It puts each socket of a namespace in a
// TextSocket, as the WebSocket and SSE routes do, so the server core does not change. Each frame
// is the one string argument of the event `dovetail`, in both directions. The entry has no
// runtime dependency: it takes the parts of a Socket.IO server that it uses.
import type { DovetailServer, User } from './server'
import { TextSocket } from './socket'

/** The event of each frame. */
export const FRAME_EVENT = 'dovetail'
/** The event before the server closes a connection, with `{ code, reason }`: Socket.IO has no close codes. */
export const CLOSE_EVENT = 'dovetail:close'

/** The parts of a Socket.IO server socket that the entry uses. */
export interface SocketIoServerSocket {
  emit(event: string, ...args: unknown[]): unknown
  on(event: string, listener: (...args: never[]) => void): unknown
  disconnect(close?: boolean): unknown
  /**
   * The Engine.IO connection. The entry reads the packets that wait (`writeBuffer`, private in
   * the types of Engine.IO) and the WebSocket under it, so it checks each field.
   */
  readonly conn?: unknown
}

/** The parts of a Socket.IO namespace that the entry uses. */
export interface SocketIoNamespace {
  on(event: 'connection', listener: (socket: SocketIoServerSocket) => void): unknown
  off(event: 'connection', listener: (socket: SocketIoServerSocket) => void): unknown
}

/** The parts of a Socket.IO `Server` that the entry uses. */
export interface SocketIoServer {
  /** The Engine.IO server. Socket.IO makes it when it attaches to an HTTP server. */
  readonly engine?: { readonly opts?: { readonly maxHttpBufferSize?: number } }
  of(namespace: string): SocketIoNamespace
}

export interface AttachSocketIoOptions {
  /** The namespace of the Dovetail server. Default `/dovetail`. */
  namespace?: string
}

/** The default `maxHttpBufferSize` of Engine.IO. */
const ENGINE_DEFAULT = 1e6

/**
 * The smallest `maxHttpBufferSize` that holds the largest frame. Socket.IO sends a frame as a
 * JSON string, so each `"` and `\` of the frame takes two bytes.
 */
export function minBufferSize<U extends User>(server: DovetailServer<U>): number {
  return 2 * server.limits.maxMessageBytes + 4096
}

/** The size of a packet of Engine.IO: a string, or binary data. */
function size(packet: unknown): number {
  const data = typeof packet === 'object' && packet !== null && 'data' in packet ? packet.data : ''
  if (typeof data === 'string') return data.length
  return data instanceof ArrayBuffer || ArrayBuffer.isView(data) ? data.byteLength : 0
}

/** The bytes that wait to go: the packets of Engine.IO and the buffer of its WebSocket. */
function waiting(socket: SocketIoServerSocket): number {
  const conn = socket.conn
  if (typeof conn !== 'object' || conn === null) return 0
  let bytes = 0
  if ('writeBuffer' in conn && Array.isArray(conn.writeBuffer)) {
    for (const packet of conn.writeBuffer) bytes += size(packet)
  }
  const transport = 'transport' in conn ? conn.transport : undefined
  const ws =
    typeof transport === 'object' && transport !== null && 'socket' in transport
      ? transport.socket
      : undefined
  if (typeof ws === 'object' && ws !== null && 'bufferedAmount' in ws) {
    if (typeof ws.bufferedAmount === 'number') bytes += ws.bufferedAmount
  }
  return bytes
}

/**
 * Serves `server` on a namespace of a Socket.IO server. Attach the Socket.IO server to its HTTP
 * server first, with a `maxHttpBufferSize` of `minBufferSize(server)` or more. Returns a function
 * that stops: the namespace takes no new socket, and each open socket closes with 1001.
 *
 * ```ts
 * const io = new Server(http, { maxHttpBufferSize: minBufferSize(server) })
 * attachSocketIo(server, io)
 * ```
 */
export function attachSocketIo<U extends User>(
  server: DovetailServer<U>,
  io: SocketIoServer,
  options: AttachSocketIoOptions = {},
): () => void {
  if (!io.engine) {
    throw new Error('attachSocketIo: attach the Socket.IO server to an HTTP server first')
  }
  const min = minBufferSize(server)
  const max = io.engine.opts?.maxHttpBufferSize ?? ENGINE_DEFAULT
  if (max < min) {
    throw new Error(
      `attachSocketIo: set maxHttpBufferSize to ${min} or more (it is ${max}). Socket.IO sends ` +
        'each frame as a JSON string, so a frame can take two times its size.',
    )
  }
  const namespace = io.of(options.namespace ?? '/dovetail')
  const open = new Set<TextSocket>()
  const connection = (socket: SocketIoServerSocket) => {
    const text = new TextSocket(
      {
        send: frame => socket.emit(FRAME_EVENT, frame),
        // The close event goes after the frames before it, then the disconnect (the spike of M11).
        close: (code, reason) => {
          socket.emit(CLOSE_EVENT, { code, reason })
          socket.disconnect()
        },
        buffered: () => waiting(socket),
      },
      server.limits,
    )
    open.add(text)
    text.onClose(() => open.delete(text))
    // An argument that is not a string is not JSON text: it gets an `invalid-message` error.
    socket.on(FRAME_EVENT, (frame: unknown) => text.receive(typeof frame === 'string' ? frame : ''))
    socket.on('disconnect', (reason: string) =>
      text.closed(
        reason === 'client namespace disconnect'
          ? { code: 1000, reason, wasClean: true }
          : { code: 1006, reason, wasClean: false },
      ),
    )
    server.accept(text)
  }
  namespace.on('connection', connection)
  return () => {
    namespace.off('connection', connection)
    for (const text of [...open]) text.close(1001, 'going away')
  }
}
