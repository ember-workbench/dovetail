// Runs the conformance cases against a server. A runner gives one wire client for each
// connection of a case: a WebSocket, SSE or ActionCable transport, or any other wire.
import { encodeMessage } from '@dovetail-ts/protocol'
import type { ClientTransport } from '@dovetail-ts/protocol'
import type { ClientName, ConformanceCase } from './cases'

/** One connection to the server under test, as text frames in and messages out. */
export interface WireClient {
  /** Sends one frame as it is. */
  sendText(text: string): void
  /** The next message from the server. Rejects after `timeoutMs`, or when the wire closes. */
  next(timeoutMs: number): Promise<unknown>
  close(): void
}

/** True when `actual` has each field of `expected`. Arrays must have the same length. */
export function matches(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((item, i) => matches(actual[i], item))
    )
  }
  if (typeof expected === 'object' && expected !== null) {
    if (typeof actual !== 'object' || actual === null || Array.isArray(actual)) return false
    return Object.entries(expected).every(
      ([key, value]) => key in actual && matches((actual as Record<string, unknown>)[key], value),
    )
  }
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

/** Runs one case. Throws an error that names the step when the server does not conform. */
export async function runCase(
  c: ConformanceCase,
  connect: (client: ClientName) => Promise<WireClient>,
  options: RunOptions = {},
): Promise<void> {
  const wires = new Map<ClientName, WireClient>()
  /** The session of the welcome of each client. */
  const sessions = new Map<ClientName, string>()
  const wire = async (name: ClientName) => {
    let found = wires.get(name)
    if (!found) wires.set(name, (found = await connect(name)))
    return found
  }
  try {
    for (const [index, step] of c.steps.entries()) {
      const client = await wire(step.client ?? 'a')
      const where = `${c.id}: step ${index + 1} (client ${step.client ?? 'a'})`
      if ('send' in step)
        client.sendText(encodeMessage(withSessions(step.send, sessions) as typeof step.send))
      else if ('sendRaw' in step) client.sendText(step.sendRaw)
      else if ('close' in step) client.close()
      else {
        let actual: unknown
        try {
          actual = await client.next(options.timeoutMs ?? 5000)
        } catch (error) {
          throw new Error(`${where}: expected ${JSON.stringify(step.expect)}, but ${error}`, {
            cause: error,
          })
        }
        const expected = withSessions(step.expect, sessions)
        if (!matches(actual, expected)) {
          throw new Error(
            `${where}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
          )
        }
        const welcome = actual as { type?: unknown; session?: unknown }
        if (welcome.type === 'welcome' && typeof welcome.session === 'string')
          sessions.set(step.client ?? 'a', welcome.session)
      }
    }
  } finally {
    for (const client of wires.values()) client.close()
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
