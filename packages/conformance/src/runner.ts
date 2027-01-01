// Runs the conformance cases against a server. A runner gives one wire client for each
// connection of a case: a WebSocket, SSE or ActionCable transport, or any other wire.
import { encodeMessage } from '@dovetail-ts/protocol'
import type { ClientTransport } from '@dovetail-ts/protocol'
import type { ClientName, ConformanceCase, Step } from './cases'

/** One connection to the server under test, as text frames in and messages out. */
export interface WireClient {
  /** Sends one frame as it is. */
  sendText(text: string): void
  /** The next message from the server. Rejects after `timeoutMs`, or when the wire closes. */
  next(timeoutMs: number): Promise<unknown>
  close(): void
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function matchesItems(actual: unknown, expected: unknown[]): boolean {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false
  return expected.every((item, i) => matches(actual[i], item))
}

function matchesFields(actual: unknown, expected: Record<string, unknown>): boolean {
  if (!isObject(actual)) return false
  return Object.entries(expected).every(
    ([key, value]) => key in actual && matches(actual[key], value),
  )
}

/** True when `actual` has each field of `expected`. Arrays must have the same length. */
export function matches(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) return matchesItems(actual, expected)
  if (isObject(expected)) return matchesFields(actual, expected)
  return Object.is(actual, expected)
}

export interface RunOptions {
  /** The time to wait for each expected message. Default 5000 ms. */
  timeoutMs?: number
}

/**
 * Puts the session id of each client in place of `{{session:<client>}}` in each string of a
 * value. A server chooses the session ids, so a case that names a peer (a signal) uses this.
 */
function withSessions(value: unknown, sessions: Map<ClientName, string>): unknown {
  if (typeof value === 'string')
    return value.replace(
      /\{\{session:(a|b)\}\}/g,
      (text, name: ClientName) => sessions.get(name) ?? text,
    )
  if (Array.isArray(value)) return value.map(item => withSessions(item, sessions))
  if (typeof value === 'object' && value !== null)
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, withSessions(item, sessions)]),
    )
  return value
}

/** The clients of one case, and the steps that they do. */
class CaseRun {
  readonly #wires = new Map<ClientName, WireClient>()
  /** The session of the welcome of each client. */
  readonly #sessions = new Map<ClientName, string>()
  readonly #connect: (client: ClientName) => Promise<WireClient>
  readonly #timeoutMs: number

  constructor(connect: (client: ClientName) => Promise<WireClient>, options: RunOptions) {
    this.#connect = connect
    this.#timeoutMs = options.timeoutMs ?? 5000
  }

  /** Does one step. `where` names the step in an error. */
  async step(step: Step, name: ClientName, where: string): Promise<void> {
    const client = await this.#wire(name)
    if ('send' in step)
      client.sendText(encodeMessage(withSessions(step.send, this.#sessions) as typeof step.send))
    else if ('sendRaw' in step) client.sendText(step.sendRaw)
    else if ('close' in step) client.close()
    else this.#welcomed(name, await this.#expect(client, step.expect, where))
  }

  close(): void {
    for (const client of this.#wires.values()) client.close()
  }

  async #wire(name: ClientName): Promise<WireClient> {
    let found = this.#wires.get(name)
    if (!found) this.#wires.set(name, (found = await this.#connect(name)))
    return found
  }

  /** Waits for the next message, and compares it with `template`. Gives the message. */
  async #expect(client: WireClient, template: unknown, where: string): Promise<unknown> {
    let actual: unknown
    try {
      actual = await client.next(this.#timeoutMs)
    } catch (error) {
      throw new Error(`${where}: expected ${JSON.stringify(template)}, but ${error}`, {
        cause: error,
      })
    }
    const expected = withSessions(template, this.#sessions)
    if (matches(actual, expected)) return actual
    throw new Error(`${where}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }

  /** Keeps the session of a client when `message` is its welcome. */
  #welcomed(name: ClientName, message: unknown): void {
    const welcome = message as { type?: unknown; session?: unknown }
    if (welcome.type === 'welcome' && typeof welcome.session === 'string')
      this.#sessions.set(name, welcome.session)
  }
}

/** Runs one case. Throws an error that names the step when the server does not conform. */
export async function runCase(
  c: ConformanceCase,
  connect: (client: ClientName) => Promise<WireClient>,
  options: RunOptions = {},
): Promise<void> {
  const run = new CaseRun(connect, options)
  try {
    for (const [index, step] of c.steps.entries()) {
      const name = step.client ?? 'a'
      await run.step(step, name, `${c.id}: step ${index + 1} (client ${name})`)
    }
  } finally {
    run.close()
  }
}

/** A transport with a raw send, as the Dovetail transports have. */
export type TextTransport = ClientTransport & { sendText(text: string): void }

/** Opens a transport and makes it a wire client. */
export async function transportWire(transport: TextTransport): Promise<WireClient> {
  const queue: unknown[] = []
  const waiters: { resolve(m: unknown): void; reject(e: Error): void }[] = []
  let closed: string | undefined
  transport.onMessage(message => {
    const waiter = waiters.shift()
    if (waiter) waiter.resolve(message)
    else queue.push(message)
  })
  transport.onClose(info => {
    closed = `the connection closed (${info.code} ${info.reason})`
    for (const waiter of waiters.splice(0)) waiter.reject(new Error(closed))
  })
  await transport.open()
  return {
    sendText: text => transport.sendText(text),
    close: () => transport.close(),
    next: timeoutMs =>
      new Promise((resolve, reject) => {
        if (queue.length > 0) return resolve(queue.shift())
        if (closed) return reject(new Error(closed))
        const waiter = {
          resolve: (m: unknown) => {
            clearTimeout(timer)
            resolve(m)
          },
          reject: (e: Error) => {
            clearTimeout(timer)
            reject(e)
          },
        }
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1)
          reject(new Error(`no message in ${timeoutMs} ms`))
        }, timeoutMs)
        waiters.push(waiter)
      }),
  }
}
