// The `signal` frame on two servers of one app on one bus (ADR 0027, ADR 0033): the server of
// the sender makes all the checks, and the server of the target gives the signal only to a
// session of version 2 in that room.
import { afterEach, describe, expect, it } from 'vitest'
import type { ClientTransport, ServerMessage } from '@dovetail-ts/protocol'
import { FakeHub } from '../../test-support/src/index.ts'
import { MemoryServerBus, createDovetailServer } from '../src/index.ts'
import type { BusMessage, DovetailServer, DovetailServerOptions, ServerBus } from '../src/index.ts'

async function client(hub: FakeHub) {
  const transport: ClientTransport = hub.connect()
  const inbox: ServerMessage[] = []
  const waiters: ((m: ServerMessage) => void)[] = []
  transport.onMessage(m => {
    const waiter = waiters.shift()
    if (waiter) waiter(m)
    else inbox.push(m)
  })
  await transport.open()
  return {
    send: transport.send.bind(transport),
    next: () =>
      new Promise<ServerMessage>((resolve, reject) => {
        const m = inbox.shift()
        if (m) return resolve(m)
        waiters.push(resolve)
        setTimeout(() => reject(new Error('no message')), 500)
      }),
    /** True when no message arrives in a short time. */
    quiet: async () => {
      await new Promise(r => setTimeout(r, 30))
      return inbox.length === 0
    },
  }
}

/** A bus that keeps each message that a server publishes. */
class CountingBus implements ServerBus {
  readonly inner = new MemoryServerBus()
  readonly sent: BusMessage[] = []
  publish(message: BusMessage): Promise<void> {
    this.sent.push(message)
    return this.inner.publish(message)
  }
  subscribe(listener: (message: BusMessage) => void): () => void {
    return this.inner.subscribe(listener)
  }
  signals(): BusMessage[] {
    return this.sent.filter(m => m.type === 'signal')
  }
}

const servers: DovetailServer[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

function serverOn(bus: ServerBus, options: DovetailServerOptions = {}) {
  const hub = new FakeHub()
  const server = createDovetailServer({
    authenticate: token => ({ id: token ?? 'anonymous' }),
    onWarning: () => {},
    signals: true,
    bus,
    ...options,
  })
  servers.push(server)
  hub.onConnection(peer => server.accept(peer))
  return { hub, server }
}

function pair(options: DovetailServerOptions = {}) {
  const bus = new CountingBus()
  return { bus, a: serverOn(bus, options), b: serverOn(bus, options) }
}

/** A client that said hello with `versions` and joined `rooms`. */
async function peer(hub: FakeHub, token: string, rooms: string[], versions = [1, 2]) {
  const c = await client(hub)
  c.send({ type: 'hello', versions, token })
  const welcome = await c.next()
  if (welcome.type !== 'welcome') throw new Error(`no welcome: ${JSON.stringify(welcome)}`)
  for (const [i, room] of rooms.entries()) {
    c.send({ type: 'join', id: `j${i}`, room })
    await c.next()
  }
  return { ...c, session: welcome.session }
}

const offer = { description: { type: 'offer', sdp: 'v=0' } }

describe('signals on two servers', () => {
  it('relays a signal to the target on the other server, with the session and the user of the sender', async () => {
    const { a, b } = pair()
    const ann = await peer(a.hub, 'ann', ['meet:1'])
    const bob = await peer(b.hub, 'bob', ['meet:1'])
    const cy = await peer(b.hub, 'cy', ['meet:1'])
    ann.send({ type: 'signal', id: 'g1', room: 'meet:1', to: bob.session, data: offer })
    expect(await bob.next()).toEqual({
      type: 'signal',
      room: 'meet:1',
      from: ann.session,
      user: { id: 'ann' },
      data: offer,
    })
    expect(await cy.quiet()).toBe(true)
    expect(await ann.quiet()).toBe(true)
  })

  it('does not send a signal to the bus when the target is on the same server', async () => {
    const { bus, a } = pair()
    const ann = await peer(a.hub, 'ann', ['meet:1'])
    const bob = await peer(a.hub, 'bob', ['meet:1'])
    ann.send({ type: 'signal', id: 'g1', room: 'meet:1', to: bob.session, data: offer })
    expect(await bob.next()).toMatchObject({ type: 'signal', from: ann.session })
    expect(bus.signals()).toEqual([])
  })

  it('puts no signal on the bus that the server of the sender refuses', async () => {
    const { bus, a, b } = pair({ signals: (_user, room) => room !== 'meet:closed' })
    const ann = await peer(a.hub, 'ann', ['meet:1', 'meet:closed'])
    const bob = await peer(b.hub, 'bob', ['meet:1', 'meet:closed'])
    ann.send({ type: 'signal', id: 'g1', room: 'meet:closed', to: bob.session, data: offer })
    expect(await ann.next()).toMatchObject({ type: 'error', ref: 'g1', code: 'forbidden' })
    ann.send({ type: 'signal', id: 'g2', room: 'meet:2', to: bob.session, data: offer })
    expect(await ann.next()).toMatchObject({ type: 'error', ref: 'g2', code: 'not-joined' })
    const big = { sdp: 'x'.repeat(20_000) }
    ann.send({ type: 'signal', id: 'g3', room: 'meet:1', to: bob.session, data: big })
    expect(await ann.next()).toMatchObject({ type: 'error', ref: 'g3', code: 'too-large' })
    expect(await bob.quiet()).toBe(true)
    expect(bus.signals()).toEqual([])
  })

  it('gives the signal only to a session of version 2 that is in the room', async () => {
    const { a, b } = pair()
    const ann = await peer(a.hub, 'ann', ['meet:1'])
    const old = await peer(b.hub, 'old', ['meet:1'], [1])
    const away = await peer(b.hub, 'away', ['meet:2'])
    for (const [i, to] of [old.session, away.session, 's-nobody'].entries())
      ann.send({ type: 'signal', id: `g${i}`, room: 'meet:1', to, data: offer })
    expect(await old.quiet()).toBe(true)
    expect(await away.quiet()).toBe(true)
    // A missing target is a silent drop on both servers.
    expect(await ann.quiet()).toBe(true)
  })

  it('does not relay a signal that the target left before it came', async () => {
    const { a, b } = pair()
    const ann = await peer(a.hub, 'ann', ['meet:1'])
    const bob = await peer(b.hub, 'bob', ['meet:1'])
    bob.send({ type: 'leave', id: 'l1', room: 'meet:1' })
    expect(await bob.next()).toMatchObject({ type: 'ack', ref: 'l1' })
    ann.send({ type: 'signal', id: 'g1', room: 'meet:1', to: bob.session, data: offer })
    expect(await bob.quiet()).toBe(true)
  })

  it('sends a signal of the bus that is not valid to onError, and gives it to no one', async () => {
    const bus = new MemoryServerBus()
    const errors: unknown[] = []
    const { hub } = serverOn(bus, { onError: error => errors.push(error) })
    const bob = await peer(hub, 'bob', ['meet:1'])
    const bad = {
      type: 'signal',
      server: 'other',
      room: 'meet:1',
      from: 's-1',
      to: bob.session,
      data: 'not an object',
    }
    await bus.publish(bad as unknown as BusMessage)
    await new Promise(r => setTimeout(r, 0))
    expect(errors).toHaveLength(1)
    expect(await bob.quiet()).toBe(true)
  })

  it('gives a signal of the bus to no session when this server has no signals', async () => {
    const bus = new MemoryServerBus()
    const { hub } = serverOn(bus, { signals: undefined })
    const bob = await peer(hub, 'bob', ['meet:1'])
    await bus.publish({
      type: 'signal',
      server: 'other',
      room: 'meet:1',
      from: 's-1',
      to: bob.session,
      data: offer,
    })
    expect(await bob.quiet()).toBe(true)
  })
})
