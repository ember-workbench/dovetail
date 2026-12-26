// The `signal` frame on the Node server (protocol version 2, ADR 0033): FR-C1, the limits,
// the `signals` and `iceServers` options, and no change for a session of version 1 (NFR-C1).
import { afterEach, describe, expect, it } from 'vitest'
import type { ClientTransport, IceServer, ServerMessage } from '@dovetail-ts/protocol'
import { FakeHub } from '../../test-support/src/index.ts'
import { createDovetailServer } from '../src/index.ts'
import type { DovetailServer, DovetailServerOptions } from '../src/index.ts'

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
    transport,
    send: transport.send.bind(transport),
    next: () =>
      new Promise<ServerMessage>((resolve, reject) => {
        const m = inbox.shift()
        if (m) return resolve(m)
        waiters.push(resolve)
        setTimeout(() => reject(new Error('no message')), 500)
      }),
    /** Sends a ping, and gives the messages that came before the pong. */
    drain: async () => {
      transport.send({ type: 'ping', id: 'drain' })
      const seen: ServerMessage[] = []
      for (;;) {
        const m = await new Promise<ServerMessage>((resolve, reject) => {
          const next = inbox.shift()
          if (next) return resolve(next)
          waiters.push(resolve)
          setTimeout(() => reject(new Error('no pong')), 500)
        })
        if (m.type === 'pong' && m.ref === 'drain') return seen
        seen.push(m)
      }
    },
  }
}

let server: DovetailServer | undefined
afterEach(() => server?.close())

function setup(options: DovetailServerOptions = {}) {
  const hub = new FakeHub()
  server = createDovetailServer({
    authenticate: token => (token === 'bad' ? null : { id: token ?? 'anonymous' }),
    onWarning: () => {},
    signals: true,
    ...options,
  })
  const s = server
  hub.onConnection(peer => s.accept(peer))
  return { hub, server: s }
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
  return { ...c, welcome, session: welcome.session }
}

const offer = { description: { type: 'offer', sdp: 'v=0' } }

describe('the version', () => {
  it('is 2 when the host turns signals on', async () => {
    const { hub } = setup()
    const a = await peer(hub, 'u1', [])
    expect(a.welcome.version).toBe(2)
  })

  it('stays 1 without the signals option, so nothing changes for a server that does not ask', async () => {
    const { hub } = setup({ signals: undefined })
    const a = await peer(hub, 'u1', [])
    expect(a.welcome.version).toBe(1)
    expect(a.welcome).not.toHaveProperty('iceServers')
  })

  it('is 1 for a client that knows only version 1', async () => {
    const { hub } = setup()
    const a = await peer(hub, 'u1', [], [1])
    expect(a.welcome.version).toBe(1)
  })
})

describe('the relay', () => {
  it('relays a signal to the one target, with the session and the user of the sender', async () => {
    const { hub } = setup()
    const a = await peer(hub, 'u1', ['meet:1'])
    const b = await peer(hub, 'u2', ['meet:1'])
    const c = await peer(hub, 'u3', ['meet:1'])
    a.send({ type: 'signal', id: 'g1', room: 'meet:1', to: b.session, data: offer })
    expect(await b.next()).toEqual({
      type: 'signal',
      room: 'meet:1',
      from: a.session,
      user: { id: 'u1' },
      data: offer,
    })
    expect(await c.drain()).toEqual([])
    expect(await a.drain()).toEqual([])
  })

  it('sets from and user itself, and ignores the values of the client', async () => {
    const { hub } = setup()
    const a = await peer(hub, 'u1', ['meet:1'])
    const b = await peer(hub, 'u2', ['meet:1'])
    a.send({
      type: 'signal',
      id: 'g1',
      room: 'meet:1',
      to: b.session,
      from: b.session,
      user: { id: 'admin' },
      data: {},
    })
    expect(await b.next()).toMatchObject({ from: a.session, user: { id: 'u1' } })
  })

  it('sends no user for a session with no user', async () => {
    const { hub } = setup({ authenticate: undefined })
    const a = await peer(hub, 'x', ['meet:1'])
    const b = await peer(hub, 'y', ['meet:1'])
    a.send({ type: 'signal', id: 'g1', room: 'meet:1', to: b.session, data: {} })
    const got = await b.next()
    expect(got).toEqual({ type: 'signal', room: 'meet:1', from: a.session, data: {} })
  })

  it('keeps the order of the signals of one sender', async () => {
    const { hub } = setup()
    const a = await peer(hub, 'u1', ['meet:1'])
    const b = await peer(hub, 'u2', ['meet:1'])
    for (let i = 0; i < 5; i++)
      a.send({ type: 'signal', id: `g${i}`, room: 'meet:1', to: b.session, data: { n: i } })
    const got = [await b.next(), await b.next(), await b.next(), await b.next(), await b.next()]
    expect(got.map(m => (m.type === 'signal' ? m.data['n'] : -1))).toEqual([0, 1, 2, 3, 4])
  })
})

describe('FR-C1: who can signal whom', () => {
  it('refuses a signal to a room that the sender did not join, with not-joined', async () => {
    const { hub } = setup()
    const a = await peer(hub, 'u1', ['meet:2'])
    const b = await peer(hub, 'u2', ['meet:1'])
    a.send({ type: 'signal', id: 'g1', room: 'meet:1', to: b.session, data: offer })
    expect(await a.next()).toMatchObject({ type: 'error', ref: 'g1', code: 'not-joined' })
    expect(await b.drain()).toEqual([])
  })

  it('drops a signal to a peer outside the room, and sends no error', async () => {
    const { hub } = setup()
    const a = await peer(hub, 'u1', ['meet:1'])
    const b = await peer(hub, 'u2', ['meet:2'])
    a.send({ type: 'signal', id: 'g1', room: 'meet:1', to: b.session, data: offer })
    expect(await a.drain()).toEqual([])
    expect(await b.drain()).toEqual([])
  })

  it('drops a signal to a session that does not exist, and sends no error', async () => {
    const { hub } = setup()
    const a = await peer(hub, 'u1', ['meet:1'])
    a.send({ type: 'signal', id: 'g1', room: 'meet:1', to: 's-nobody', data: offer })
    expect(await a.drain()).toEqual([])
  })

  it('drops a signal to a peer that left the room', async () => {
    const { hub } = setup()
    const a = await peer(hub, 'u1', ['meet:1'])
    const b = await peer(hub, 'u2', ['meet:1'])
    b.send({ type: 'leave', id: 'l1', room: 'meet:1' })
    await b.next()
    a.send({ type: 'signal', id: 'g1', room: 'meet:1', to: b.session, data: offer })
    expect(await a.drain()).toEqual([])
    expect(await b.drain()).toEqual([])
  })

  it('drops a signal to a peer that closed', async () => {
    const { hub } = setup()
    const a = await peer(hub, 'u1', ['meet:1'])
    const b = await peer(hub, 'u2', ['meet:1'])
    b.transport.close()
    await new Promise(r => setTimeout(r, 10))
    a.send({ type: 'signal', id: 'g1', room: 'meet:1', to: b.session, data: offer })
    expect(await a.drain()).toEqual([])
  })

  it('never sends a signal to a session of version 1', async () => {
    const { hub } = setup()
    const a = await peer(hub, 'u1', ['meet:1'])
    const old = await peer(hub, 'u2', ['meet:1'], [1])
    a.send({ type: 'signal', id: 'g1', room: 'meet:1', to: old.session, data: offer })
    expect(await a.drain()).toEqual([])
    expect(await old.drain()).toEqual([])
  })

  it('refuses a signal from a session of version 1 with invalid-message', async () => {
    const { hub } = setup()
    const old = await peer(hub, 'u1', ['meet:1'], [1])
    const b = await peer(hub, 'u2', ['meet:1'])
    old.send({ type: 'signal', id: 'g1', room: 'meet:1', to: b.session, data: offer })
    expect(await old.next()).toMatchObject({ type: 'error', ref: 'g1', code: 'invalid-message' })
    expect(await b.drain()).toEqual([])
  })

  it('refuses a signal with no id or no target with invalid-message', async () => {
    const { hub } = setup()
    const a = await peer(hub, 'u1', ['meet:1'])
    const b = await peer(hub, 'u2', ['meet:1'])
    a.send({ type: 'signal', room: 'meet:1', to: b.session, data: offer })
    expect(await a.next()).toMatchObject({ type: 'error', code: 'invalid-message' })
    a.send({ type: 'signal', id: 'g2', room: 'meet:1', data: offer })
    expect(await a.next()).toMatchObject({ type: 'error', ref: 'g2', code: 'invalid-message' })
    expect(await b.drain()).toEqual([])
  })

  it('allows only true from the signals hook', async () => {
    const { hub } = setup({ signals: () => undefined as never })
    const a = await peer(hub, 'u1', ['meet:1'])
    const b = await peer(hub, 'u2', ['meet:1'])
    a.send({ type: 'signal', id: 'g1', room: 'meet:1', to: b.session, data: offer })
    expect(await a.next()).toMatchObject({ type: 'error', ref: 'g1', code: 'forbidden' })
    expect(await b.drain()).toEqual([])
  })

  it('asks the signals hook for each signal, and refuses with forbidden when it says no', async () => {
    const asked: [string | undefined, string][] = []
    const { hub } = setup({
      signals: (user, room) => {
        asked.push([user?.id, room])
        return room === 'meet:open'
      },
    })
    const a = await peer(hub, 'u1', ['meet:open', 'meet:closed'])
    const b = await peer(hub, 'u2', ['meet:open', 'meet:closed'])
    a.send({ type: 'signal', id: 'g1', room: 'meet:closed', to: b.session, data: offer })
    expect(await a.next()).toMatchObject({ type: 'error', ref: 'g1', code: 'forbidden' })
    a.send({ type: 'signal', id: 'g2', room: 'meet:open', to: b.session, data: offer })
    expect(await b.next()).toMatchObject({ type: 'signal', room: 'meet:open' })
    expect(asked).toEqual([
      ['u1', 'meet:closed'],
      ['u1', 'meet:open'],
    ])
  })

  it('sends a safe internal error when the signals hook throws', async () => {
    const errors: unknown[] = []
    const { hub } = setup({
      signals: () => {
        throw new Error('secret detail')
      },
      onError: error => errors.push(error),
    })
    const a = await peer(hub, 'u1', ['meet:1'])
    const b = await peer(hub, 'u2', ['meet:1'])
    a.send({ type: 'signal', id: 'g1', room: 'meet:1', to: b.session, data: offer })
    expect(await a.next()).toEqual({
      type: 'error',
      ref: 'g1',
      code: 'internal',
      message: 'Internal error.',
    })
    expect(errors).toHaveLength(1)
  })
})

describe('the limits', () => {
  it('refuses data over maxSignalBytes with too-large, and relays data at the limit', async () => {
    const { hub } = setup({ limits: { maxSignalBytes: 100 } })
    const a = await peer(hub, 'u1', ['meet:1'])
    const b = await peer(hub, 'u2', ['meet:1'])
    // {"s":"…"} is 8 bytes and the text.
    a.send({ type: 'signal', id: 'g1', room: 'meet:1', to: b.session, data: { s: 'é'.repeat(47) } })
    expect(await a.next()).toMatchObject({ type: 'error', ref: 'g1', code: 'too-large' })
    a.send({ type: 'signal', id: 'g2', room: 'meet:1', to: b.session, data: { s: 'x'.repeat(92) } })
    expect(await b.next()).toMatchObject({ type: 'signal', data: { s: 'x'.repeat(92) } })
  })

  it('has a default size limit of 16 384 bytes', () => {
    const { server } = setup()
    expect(server.limits.maxSignalBytes).toBe(16_384)
    expect(server.limits.maxSignalsPerSecond).toBe(20)
    expect(server.limits.signalBurst).toBe(60)
  })

  it('answers rate-limited over the signal burst, keeps the connection, and takes more later', async () => {
    let now = 0
    const { hub } = setup({
      limits: { maxSignalsPerSecond: 2, signalBurst: 3 },
      clock: { now: () => now, setTimeout, clearTimeout },
    })
    const a = await peer(hub, 'u1', ['meet:1'])
    const b = await peer(hub, 'u2', ['meet:1'])
    for (let i = 1; i <= 4; i++)
      a.send({ type: 'signal', id: `g${i}`, room: 'meet:1', to: b.session, data: { n: i } })
    expect(await a.next()).toMatchObject({ type: 'error', ref: 'g4', code: 'rate-limited' })
    const got = [await b.next(), await b.next(), await b.next()]
    expect(got.map(m => (m.type === 'signal' ? m.data['n'] : 0))).toEqual([1, 2, 3])
    now = 500
    a.send({ type: 'signal', id: 'g5', room: 'meet:1', to: b.session, data: { n: 5 } })
    expect(await b.next()).toMatchObject({ type: 'signal', data: { n: 5 } })
    a.send({ type: 'signal', id: 'g6', room: 'meet:1', to: b.session, data: { n: 6 } })
    expect(await a.next()).toMatchObject({ type: 'error', ref: 'g6', code: 'rate-limited' })
    expect(a.transport.isOpen).toBe(true)
  })

  it('does not take a signal from the rate of other frames: a ping after a refused signal works', async () => {
    const { hub } = setup({ limits: { maxSignalsPerSecond: 1, signalBurst: 1 } })
    const a = await peer(hub, 'u1', ['meet:1'])
    const b = await peer(hub, 'u2', ['meet:1'])
    a.send({ type: 'signal', id: 'g1', room: 'meet:1', to: b.session, data: {} })
    a.send({ type: 'signal', id: 'g2', room: 'meet:1', to: b.session, data: {} })
    expect(await a.next()).toMatchObject({ type: 'error', ref: 'g2', code: 'rate-limited' })
    expect(await a.drain()).toEqual([])
  })
})

describe('iceServers', () => {
  const turn: IceServer[] = [
    { urls: ['turn:turn.example.com:3478'], username: '1:u1', credential: 'c' },
  ]

  it('sends the ICE servers of the hook in the welcome of a session of version 2', async () => {
    const users: (string | undefined)[] = []
    const { hub } = setup({
      iceServers: user => {
        users.push(user?.id)
        return turn
      },
    })
    const a = await peer(hub, 'u1', [])
    expect(a.welcome).toEqual({
      type: 'welcome',
      version: 2,
      session: a.session,
      user: { id: 'u1' },
      iceServers: turn,
    })
    expect(users).toEqual(['u1'])
  })

  it('does not call the hook for a session of version 1', async () => {
    let calls = 0
    const { hub } = setup({
      iceServers: () => {
        calls++
        return turn
      },
    })
    const a = await peer(hub, 'u1', [], [1])
    expect(a.welcome).not.toHaveProperty('iceServers')
    expect(calls).toBe(0)
  })

  it('sends no field for an empty list, and no field when the hook throws', async () => {
    const errors: unknown[] = []
    let fail = false
    const { hub } = setup({
      iceServers: () => {
        if (fail) throw new Error('no TURN')
        return []
      },
      onError: error => errors.push(error),
    })
    expect((await peer(hub, 'u1', [])).welcome).not.toHaveProperty('iceServers')
    fail = true
    const b = await peer(hub, 'u2', [])
    expect(b.welcome).not.toHaveProperty('iceServers')
    expect(b.welcome.version).toBe(2)
    expect(errors).toHaveLength(1)
  })

  it('gives no credentials to a user that authenticate refused', async () => {
    let calls = 0
    const { hub } = setup({
      iceServers: () => {
        calls++
        return turn
      },
    })
    const c = await client(hub)
    c.send({ type: 'hello', versions: [1, 2], token: 'bad' })
    expect(await c.next()).toMatchObject({ type: 'error', code: 'unauthorized' })
    expect(calls).toBe(0)
  })
})
