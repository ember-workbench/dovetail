// The Socket.IO transport (ADR 0032). Each frame is the one string argument of the event
// `dovetail`, in both directions, so the server checks the frame before it parses it. The
// transport does not reconnect: the Connection of @dovetail-ts/core makes a new transport for
// that. It does not use the acks, the rooms or the connection state recovery of Socket.IO: the
// protocol has its own.
import { Manager } from 'socket.io-client'
import { encodeMessage, parseMessage } from '@dovetail-ts/protocol'
import type {
  ClientMessage,
  ClientTransport,
  CloseInfo,
  Limits,
  ServerMessage,
} from '@dovetail-ts/protocol'

/** The event of each frame. */
export const FRAME_EVENT = 'dovetail'
/** The event that the server sends before it closes a connection, with `{ code, reason }`. */
export const CLOSE_EVENT = 'dovetail:close'

/** The parts of a Socket.IO client socket that the transport uses. */
export interface SocketIoSocket {
  /** True while the socket connects or is connected. A socket of a manager can start at once. */
  readonly active?: boolean
  connect(): unknown
  disconnect(): unknown
  emit(event: string, ...args: unknown[]): unknown
  on(event: string, listener: (...args: never[]) => void): unknown
  /** With no arguments, removes each listener. */
  off(): unknown
}

/** The parts of a Socket.IO `Manager` that the transport uses. */
export interface SocketIoManager {
  socket(namespace: string, options?: { auth?: Record<string, unknown> }): SocketIoSocket
}

export interface SocketIoTransportOptions {
  /** The URL of the Socket.IO server, as `https://example.com`. The transport makes a manager. */
  url?: string
  /**
   * A Socket.IO manager of the app, to share one connection with its other namespaces. The
   * transport disconnects only its own socket.
   */
  manager?: SocketIoManager
  /** The namespace of the Dovetail server. Default `/dovetail`. */
  namespace?: string
  /** The path of the Socket.IO endpoint, with `url`. Default `/socket.io`. */
  path?: string
  /**
   * The Engine.IO transports, with `url`. Behind a load balancer with no sticky sessions, give
   * `['websocket']`: long polling needs each request on the same server.
   */
  transports?: ('polling' | 'websocket' | 'webtransport')[]
  /** The `auth` data of the Socket.IO handshake, for a middleware of the host. Dovetail sends its token in `hello`. */
  auth?: Record<string, unknown>
  /** The limits for the frames of the server. */
  limits?: Partial<Limits>
}

/** The close code for a disconnect with no `dovetail:close`. */
function closeOf(reason: string): CloseInfo {
  return reason === 'io server disconnect' || reason === 'io client disconnect'
    ? { code: 1000, reason, wasClean: true }
    : { code: 1006, reason, wasClean: false }
}

export class SocketIoTransport implements ClientTransport {
  readonly #options: SocketIoTransportOptions
  #socket: SocketIoSocket | undefined
  #open = false
  /** Rejects the `open()` in progress, or undefined. */
  #opening: ((error: Error) => void) | undefined
  #messages = new Set<(message: ServerMessage) => void>()
  #closes = new Set<(info: CloseInfo) => void>()

  constructor(options: SocketIoTransportOptions) {
    if (!options.url && !options.manager) {
      throw new Error('SocketIoTransport: give url or manager')
    }
    this.#options = options
  }

  get isOpen(): boolean {
    return this.#open
  }

  /** Connects the socket, and resolves on `connect`. A transport opens once. */
  open(): Promise<void> {
    if (this.#socket) return Promise.reject(new Error('SocketIoTransport: open only once'))
    const { url, path, transports, auth } = this.#options
    const manager =
      this.#options.manager ??
      new Manager(url, { path, transports, reconnection: false, autoConnect: false })
    const socket = manager.socket(
      this.#options.namespace ?? '/dovetail',
      auth ? { auth } : undefined,
    )
    this.#socket = socket
    return new Promise((resolve, reject) => {
      this.#opening = reject
      socket.on('connect', () => {
        // After a close() in the open, the transport stays closed.
        if (this.#opening !== reject) return
        this.#opening = undefined
        this.#open = true
        resolve()
      })
      socket.on('connect_error', () => {
        if (this.#opening !== reject) return
        this.#opening = undefined
        this.#release()
        reject(new Error('SocketIoTransport: could not connect'))
      })
      socket.on(FRAME_EVENT, (frame: unknown) => this.#receive(frame))
      socket.on(CLOSE_EVENT, (info: unknown) => {
        const object = typeof info === 'object' && info !== null
        const code = object && 'code' in info ? info.code : undefined
        const reason = object && 'reason' in info ? info.reason : undefined
        this.#closed({
          code: typeof code === 'number' ? code : 1000,
          reason: typeof reason === 'string' ? reason : '',
          wasClean: true,
        })
      })
      socket.on('disconnect', (reason: string) => this.#closed(closeOf(reason)))
      if (!socket.active) socket.connect()
    })
  }

  send(message: ClientMessage): void {
    this.sendText(encodeMessage(message))
  }

  /** Sends one frame as it is. For tests and proxies: `send` is the normal way. */
  sendText(text: string): void {
    if (!this.#open || !this.#socket) throw new Error('SocketIoTransport: the socket is not open')
    this.#socket.emit(FRAME_EVENT, text)
  }

  close(code = 1000, reason = ''): void {
    const opening = this.#opening
    if (opening) {
      // The socket is still connecting. Stop it, so that no socket stays open with no user.
      this.#opening = undefined
      this.#release()
      opening(new Error('SocketIoTransport: closed while it opened'))
      return
    }
    this.#closed({ code, reason, wasClean: true })
  }

  onMessage(listener: (message: ServerMessage) => void): () => void {
    this.#messages.add(listener)
    return () => this.#messages.delete(listener)
  }

  onClose(listener: (info: CloseInfo) => void): () => void {
    this.#closes.add(listener)
    return () => this.#closes.delete(listener)
  }

  #receive(frame: unknown): void {
    if (!this.#open) return
    const result = parseMessage(typeof frame === 'string' ? frame : '', {
      from: 'server',
      limits: this.#options.limits,
    })
    if (!result.ok) {
      return this.#closed({
        code: 1007,
        reason: result.error.message.slice(0, 120),
        wasClean: false,
      })
    }
    for (const listener of [...this.#messages]) listener(result.message)
  }

  /** Removes the listeners and disconnects the socket, so it does not connect again. */
  #release(): void {
    this.#socket?.off()
    this.#socket?.disconnect()
  }

  #closed(info: CloseInfo): void {
    if (!this.#open) return
    this.#open = false
    this.#release()
    for (const listener of [...this.#closes]) listener(info)
  }
}
