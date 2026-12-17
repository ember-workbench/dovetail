// The Socket.IO transport (ADR 0032). Each protocol frame is the string argument of a `frame`
// event, both ways. Socket.IO has no close codes, so a `close` event carries the code and the
// reason before a disconnect. The transport does not reconnect: the Connection of
// @dovetail-ts/core makes a new transport for that.
import { io as socketIo } from 'socket.io-client'
import type { ManagerOptions, Socket, SocketOptions } from 'socket.io-client'
import { encodeMessage, parseMessage } from '@dovetail-ts/protocol'
import type {
  ClientMessage,
  ClientTransport,
  CloseInfo,
  Limits,
  ServerMessage,
} from '@dovetail-ts/protocol'

/** The Socket.IO client options that a host can set. The transport sets the others. */
export type SocketIoOptions = Partial<
  Omit<ManagerOptions & SocketOptions, 'path' | 'reconnection' | 'autoConnect' | 'forceNew'>
>

export interface SocketIoTransportOptions {
  /**
   * The Socket.IO endpoint, as `https://example.com/dovetail/socket.io`. The origin is the
   * server, and the path is the `path` option of Socket.IO.
   */
  url: string | URL
  /** More Socket.IO client options, as `transports`, `auth`, `extraHeaders` or `withCredentials`. */
  options?: SocketIoOptions
  /** The `io` function. Default: `io` of `socket.io-client`. */
  io?: typeof socketIo
  /** The limits for the frames of the server. */
  limits?: Partial<Limits>
}

/** The `close` event of the wire: the code and the reason of the close that comes next. */
function closeEvent(data: unknown): { code: number; reason: string } | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const { code, reason } = data as { code?: unknown; reason?: unknown }
  if (typeof code !== 'number' || !Number.isInteger(code)) return undefined
  return { code, reason: typeof reason === 'string' ? reason : '' }
}

export class SocketIoTransport implements ClientTransport {
  readonly #options: SocketIoTransportOptions
  #socket: Socket | undefined
  #open = false
  /** Rejects the `open()` in progress, or undefined. */
  #opening: ((error: Error) => void) | undefined
  /** The frames that arrived before the `connect` event: Socket.IO gives them first. */
  #early: unknown[] = []
  /** The `close` event of the server, when it sent one. */
  #serverClose: { code: number; reason: string } | undefined
  #messages = new Set<(message: ServerMessage) => void>()
  #closes = new Set<(info: CloseInfo) => void>()

  constructor(options: SocketIoTransportOptions) {
    this.#options = options
  }

  get isOpen(): boolean {
    return this.#open
  }

  /** Connects the socket. A transport opens once. */
  open(): Promise<void> {
    if (this.#socket) return Promise.reject(new Error('SocketIoTransport: open only once'))
    const url = new URL(this.#options.url, globalThis.location?.href)
    const socket = (this.#options.io ?? socketIo)(url.origin, {
      ...this.#options.options,
      path: url.pathname,
      // The Connection of @dovetail-ts/core connects again, with a new transport.
      reconnection: false,
      // One transport is one connection: it does not share the manager of another transport.
      forceNew: true,
      autoConnect: false,
    })
    this.#socket = socket
    return new Promise((resolve, reject) => {
      this.#opening = reject
      socket.on('connect', () => {
        // After a close() in the open, the socket is closed: it does not open the transport.
        if (this.#opening !== reject) return
        this.#opening = undefined
        this.#open = true
        resolve()
        for (const data of this.#early.splice(0)) this.#receive(data)
      })
      socket.on('connect_error', () => {
        if (this.#opening !== reject) return
        this.#opening = undefined
        socket.disconnect()
        reject(new Error('SocketIoTransport: could not open the socket'))
      })
      socket.on('frame', (data: unknown) => this.#receive(data))
      socket.on('close', (data: unknown) => (this.#serverClose = closeEvent(data)))
      socket.on('disconnect', () => {
        const info = this.#serverClose
        this.#closed(
          info
            ? { ...info, wasClean: true }
            : { code: 1006, reason: 'the socket closed', wasClean: false },
        )
      })
      socket.connect()
    })
  }

  send(message: ClientMessage): void {
    this.sendText(encodeMessage(message))
  }

  /** Sends one frame as it is. For tests and proxies: `send` is the normal way. */
  sendText(text: string): void {
    if (!this.#open || !this.#socket) throw new Error('SocketIoTransport: the socket is not open')
    this.#socket.emit('frame', text)
  }

  close(code = 1000, reason = ''): void {
    const opening = this.#opening
    if (opening) {
      // The socket is still opening. Stop it, so that no socket stays open with no user.
      this.#opening = undefined
      this.#socket?.disconnect()
      opening(new Error('SocketIoTransport: closed while it opened'))
      return
    }
    if (!this.#open) return
    // First, because `disconnect()` calls the `disconnect` listener at once.
    this.#closed({ code, reason, wasClean: true })
    // The server reads the code and the reason from this event, then the disconnect follows.
    this.#socket?.emit('close', { code, reason })
    this.#socket?.disconnect()
  }

  onMessage(listener: (message: ServerMessage) => void): () => void {
    this.#messages.add(listener)
    return () => this.#messages.delete(listener)
  }

  onClose(listener: (info: CloseInfo) => void): () => void {
    this.#closes.add(listener)
    return () => this.#closes.delete(listener)
  }

  #receive(data: unknown): void {
    if (this.#opening) this.#early.push(data)
    if (!this.#open) return
    const result = parseMessage(typeof data === 'string' ? data : '', {
      from: 'server',
      limits: this.#options.limits,
    })
    if (!result.ok) return this.close(1007, result.error.message.slice(0, 120))
    for (const listener of [...this.#messages]) listener(result.message)
  }

  #closed(info: CloseInfo): void {
    if (!this.#open) return
    this.#open = false
    for (const listener of [...this.#closes]) listener(info)
  }
}
