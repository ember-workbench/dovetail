// An in-page server: the real server core and a transport pair in one page, with no network.
// The demo of the marketing page and the Jig stories use it. The tests use `FakeHub` of the
// test support, which also has the slow and flaky modes.
import { encodeMessage, parseMessage } from '@dovetail-ts/protocol'
import type {
  ClientMessage,
  ClientTransport,
  CloseInfo,
  Message,
  ServerMessage,
  Transport,
} from '@dovetail-ts/protocol'
import { createDovetailServer } from './server'
import type { DovetailServer, DovetailServerOptions, ServerClock, User } from './server'

/** The switch of the in-page network. It has the shape of the network signal of the client. */
export interface InPageNetwork {
  readonly isOnline: boolean
  /** Goes `offline` (the open transports close) or `online`. */
  set(mode: 'online' | 'offline'): void
  /** Calls `listener` on each change. Returns a function that stops it. */
  subscribe(listener: () => void): () => void
}

export interface InPageServer<U extends User = User> {
  server: DovetailServer<U>
  /** Give it to the `Connection` as `network`, so the client sees the offline state too. */
  network: InPageNetwork
  /** A new client transport. Give it to the `Connection` as `transport`. */
  connect(): ClientTransport
}

const DROPPED: CloseInfo = { code: 1006, reason: 'offline', wasClean: false }

/** One end of an in-page connection. Each message goes as text through `parseMessage`. */
class End<Out extends Message, In extends Message> implements Transport<Out, In> {
  peer: End<In, Out> | undefined
  isOpen = false
  #messages = new Set<(message: In) => void>()
  #closes = new Set<(info: CloseInfo) => void>()

  constructor(
    /** The side whose messages this end gets. */
    readonly from: 'client' | 'server',
    readonly clock: Pick<ServerClock, 'setTimeout'>,
    readonly opened: () => Promise<void> = () => Promise.resolve(),
  ) {}

  open(): Promise<void> {
    return this.opened()
  }

  /**
   * The messages that wait for the next task, in the order of `send`. One timer sends all of
   * them. A timer for each message is not safe: a browser clamps a nested timer to 4 ms, so a
   * later message could arrive first.
   */
  #outbox: string[] = []

  send(message: Out): void {
    if (!this.isOpen) throw new Error('The in-page transport is not open.')
    this.#outbox.push(encodeMessage(message))
    if (this.#outbox.length === 1) this.clock.setTimeout(() => this.#flush(), 0)
  }

  #flush(): void {
    for (const text of this.#outbox.splice(0)) this.peer?.receive(text)
  }

  receive(text: string): void {
    if (!this.isOpen) return
    const result = parseMessage(text, { from: this.from })
    if (!result.ok) {
      this.close(1007, result.error.message)
      return
    }
    // parseMessage checked the side of the message, so it is a message of type `In`.
    for (const listener of [...this.#messages]) listener(result.message as In)
  }

  close(code = 1000, reason = ''): void {
    this.drop({ code, reason, wasClean: code === 1000 })
  }

  /** Closes both ends with `info`. */
  drop(info: CloseInfo): void {
    for (const end of [this, this.peer]) {
      if (!end?.isOpen) continue
      end.isOpen = false
      for (const listener of [...end.#closes]) listener(info)
    }
  }

  onMessage(listener: (message: In) => void): () => void {
    this.#messages.add(listener)
    return () => this.#messages.delete(listener)
  }

  onClose(listener: (info: CloseInfo) => void): () => void {
    this.#closes.add(listener)
    return () => this.#closes.delete(listener)
  }
}

/**
 * A server core (`createDovetailServer(options)`) and the client transports of the same page.
 * The messages arrive in a new task (on `options.clock` when it is given), as on a real wire.
 */
export function inPageServer<U extends User = User>(
  options: DovetailServerOptions<U> = {},
): InPageServer<U> {
  const server = createDovetailServer(options)
  const clock = options.clock ?? globalThis
  const ends = new Set<End<ClientMessage, ServerMessage>>()
  const listeners = new Set<() => void>()
  let online = true
  const network: InPageNetwork = {
    get isOnline() {
      return online
    },
    set(mode) {
      if (online === (mode === 'online')) return
      online = mode === 'online'
      if (!online) for (const end of [...ends]) end.drop(DROPPED)
      for (const listener of [...listeners]) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }

  const connect = (): ClientTransport => {
    const serverEnd = new End<ServerMessage, ClientMessage>('client', clock)
    const client = new End<ClientMessage, ServerMessage>('server', clock, async () => {
      if (client.isOpen) return
      if (!online) throw new Error('The in-page network is offline.')
      client.isOpen = serverEnd.isOpen = true
      ends.add(client)
      client.onClose(() => ends.delete(client))
      server.accept(serverEnd)
    })
    client.peer = serverEnd
    serverEnd.peer = client
    return client
  }

  return { server, network, connect }
}
