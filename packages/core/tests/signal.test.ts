// The client side of the `signal` frame (protocol version 2, ADR 0033).
import { describe, expect, it } from 'vitest'
import type { IceServer, SignalMessage } from '@dovetail-ts/protocol'
import { Connection, NetworkError, ProtocolError } from '../src/index.ts'
import { FakeClock, FakeHub, NetworkSwitch } from '../../test-support/src/index.ts'
import { createDovetailServer } from '../../server/src/server.ts'
import type { DovetailServerOptions } from '../../server/src/server.ts'
import { settle } from './helpers.ts'

const turn: IceServer[] = [{ urls: 'turn:turn.example.com', username: '1:u', credential: 'c' }]

function world(options: DovetailServerOptions = {}) {
  const clock = new FakeClock()
  const network = new NetworkSwitch()
  const hub = new FakeHub({ clock, network })
  let n = 0
  const server = createDovetailServer({
    clock,
    authenticate: token => ({ id: token ?? 'anonymous' }),
    onWarning: () => {},
    signals: true,
    ...options,
  })
  hub.onConnection(peer => server.accept(peer))
  const connect = () => {
    const token = `u${++n}`
    const connection = new Connection({
      transport: () => hub.connect(),
      clock,
      network,
      getToken: () => token,
      heartbeatInterval: 0,
    })
    connection.connect()
    return connection
  }
  return { clock, connect, server, network }
}

const inbox = (connection: Connection) => {
  const got: SignalMessage[] = []
  connection.onMessage('signal', message => got.push(message))
  return got
}

describe('Connection.signal', () => {
  it('sends a signal to one peer of a room, and the peer gets it with the sender', async () => {
    const w = world()
    const a = w.connect()
    const b = w.connect()
    const got = inbox(b)
    await Promise.all([a.join('meet:1'), b.join('meet:1'), settle(w.clock)])
    expect(a.canSignal).toBe(true)
    const id = a.signal('meet:1', b.session ?? '', { hello: 'b' })
    expect(typeof id).toBe('string')
    await settle(w.clock)
    expect(got).toEqual([
      { type: 'signal', room: 'meet:1', from: a.session, user: { id: 'u1' }, data: { hello: 'b' } },
    ])
  })

  it('keeps the ICE servers of the welcome', async () => {
    const w = world({ iceServers: () => turn })
    const a = w.connect()
    await settle(w.clock)
    expect(a.version).toBe(2)
    expect(a.iceServers).toEqual(turn)
  })

  it('cannot signal on a server of version 1, and says why', async () => {
    const w = world({ signals: false })
    const a = w.connect()
    await settle(w.clock)
    expect(a.version).toBe(1)
    expect(a.canSignal).toBe(false)
    expect(a.iceServers).toBeUndefined()
    expect(() => a.signal('meet:1', 's-x', {})).toThrow(ProtocolError)
    try {
      a.signal('meet:1', 's-x', {})
    } catch (error) {
      expect(error).toMatchObject({ code: 'unsupported-version' })
    }
  })

  it('throws a NetworkError when the connection is not open', () => {
    const w = world()
    const a = new Connection({ transport: () => new FakeHub().connect(), network: w.network })
    expect(() => a.signal('meet:1', 's-x', {})).toThrow(NetworkError)
  })

  it('gives a refusal to the error listeners, and does not change Connection.error', async () => {
    const w = world()
    const a = w.connect()
    await settle(w.clock)
    const errors: unknown[] = []
    a.onMessage('error', message => errors.push(message))
    const id = a.signal('meet:not-joined', 's-x', {})
    await settle(w.clock)
    expect(errors).toEqual([expect.objectContaining({ ref: id, code: 'not-joined' })])
    expect(a.error).toBeUndefined()
  })
})
