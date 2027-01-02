import { describe, expect, it, vi } from 'vitest'
import { SUPPORTED_VERSIONS } from '@dovetail-ts/protocol'
import type { FeedMessage, StoreOp } from '@dovetail-ts/protocol'
import { Connection, ConnectionState, NetworkError, ProtocolError } from '../src/index.ts'
import type { ConnectionOptions } from '../src/index.ts'
import { FakeServer, settle } from './helpers.ts'
import type { FakeServerOptions, JoinAnswer } from './helpers.ts'

function setup(serverOptions: FakeServerOptions = {}, options: Partial<ConnectionOptions> = {}) {
  const server = new FakeServer(serverOptions)
  const getToken = vi.fn(async () => 'token-1')
  const connection = new Connection({
    transport: () => server.hub.connect(),
    clock: server.clock,
    network: server.network,
    random: () => 1,
    backoff: { base: 100, max: 1000 },
    getToken,
    ...options,
  })
  return { server, clock: server.clock, connection, getToken }
}

const feed = (room: string, cursor: string): FeedMessage => ({
  type: 'feed',
  room,
  cursor,
  ops: [{ op: 'delete', ref: { type: 'note', id: cursor } }],
})

describe('Connection life cycle', () => {
  it('starts idle, and opens with a hello that has the versions and the token', async () => {
    const { server, clock, connection, getToken } = setup({ user: 'u1' })
    expect(connection.state).toBe(ConnectionState.Idle)
    connection.connect()
    expect(connection.state).toBe(ConnectionState.Connecting)
    await settle(clock)
    expect(connection.state).toBe(ConnectionState.Open)
    expect(getToken).toHaveBeenCalledTimes(1)
    expect(server.sent('hello')).toEqual([
      expect.objectContaining({ versions: [...SUPPORTED_VERSIONS], token: 'token-1' }),
    ])
    expect(connection.session).toBe('s1')
    expect(connection.version).toBe(1)
    expect(connection.user).toEqual({ id: 'u1' })
  })

  it('calls the state listeners on each change', async () => {
    const { clock, connection } = setup()
    const states: string[] = []
    connection.onStateChange(state => states.push(state.value))
    connection.connect()
    await settle(clock)
    expect(states).toEqual(['connecting', 'open'])
  })

  it('waits in Offline when the network is offline, and connects when it is back', async () => {
    const { server, clock, connection } = setup()
    server.network.set('offline')
    connection.connect()
    expect(connection.state).toBe(ConnectionState.Offline)
    server.network.set('online')
    await settle(clock)
    expect(connection.state).toBe(ConnectionState.Open)
  })

  it('goes Offline when the network drops, and opens again when it is back', async () => {
    const { server, clock, connection } = setup()
    connection.connect()
    await settle(clock)
    server.network.set('offline')
    await settle(clock)
    expect(connection.state).toBe(ConnectionState.Offline)
    server.network.set('online')
    await settle(clock)
    expect(connection.state).toBe(ConnectionState.Open)
    expect(server.sent('hello')).toHaveLength(2)
  })

  it('reconnects with backoff after a drop, and asks for a new token each time', async () => {
    const { server, clock, connection, getToken } = setup()
    connection.connect()
    await settle(clock)
    server.peer.close(1011, 'server restart')
    await settle(clock)
    expect(connection.state).toBe(ConnectionState.Reconnecting)
    await settle(clock, 99)
    expect(connection.state).toBe(ConnectionState.Reconnecting)
    await settle(clock, 1)
    expect(connection.state).toBe(ConnectionState.Open)
    expect(getToken).toHaveBeenCalledTimes(2)
  })

  it('makes the delay longer after each failed attempt, and resets it on open', async () => {
    const { server, clock, connection } = setup()
    const opens: number[] = []
    let refuse = 2
    const connect = server.hub.connect.bind(server.hub)
    const c2 = new Connection({
      transport: () => {
        opens.push(clock.now())
        if (refuse-- > 0) throw new Error('refused')
        return connect()
      },
      clock,
      network: server.network,
      random: () => 1,
      backoff: { base: 100, max: 1000 },
    })
    connection.close()
    c2.connect()
    await settle(clock, 100)
    await settle(clock, 200)
    expect(c2.state).toBe(ConnectionState.Open)
    // The first attempt fails at 0, the retry at 100 fails, the next retry is 200 later.
    expect(opens).toEqual([0, 100, 300])
    expect(c2.attempt).toBe(0)
  })

  it('closes for good when the server has no common version', async () => {
    const { clock, connection } = setup({ version: 99 })
    connection.connect()
    await settle(clock, 10_000)
    expect(connection.state).toBe(ConnectionState.Closed)
    expect(connection.error).toEqual({ code: 'unsupported-version', message: 'no common version' })
  })

  it('closes for good when the welcome has a version that the client does not know', async () => {
    const { clock, connection } = setup({ welcomeVersion: 7 })
    connection.connect()
    await settle(clock, 10_000)
    expect(connection.state).toBe(ConnectionState.Closed)
    expect(connection.error?.code).toBe('unsupported-version')
  })

  it('gets a new token and reconnects when the server says unauthorized', async () => {
    const { server, clock, connection, getToken } = setup({ badToken: 'old' })
    getToken.mockResolvedValueOnce('old')
    connection.connect()
    await settle(clock, 1000)
    expect(connection.state).toBe(ConnectionState.Open)
    expect(server.sent('hello').map(h => h.token)).toEqual(['old', 'token-1'])
  })

  it('retries when getToken fails', async () => {
    const { clock, connection, getToken } = setup()
    getToken.mockRejectedValueOnce(new Error('no session'))
    connection.connect()
    await settle(clock)
    expect(connection.state).toBe(ConnectionState.Reconnecting)
    await settle(clock, 1000)
    expect(connection.state).toBe(ConnectionState.Open)
  })

  it('reconnects when the server sends no welcome in the ack timeout', async () => {
    const { server, clock, connection } = setup({}, { ackTimeout: 5000 })
    let silent = true
    const connect = server.hub.connect.bind(server.hub)
    vi.spyOn(server.hub, 'connect').mockImplementation(() => {
      const transport = connect()
      if (silent) transport.onMessage = () => () => {}
      return transport
    })
    connection.connect()
    await settle(clock, 4999)
    expect(connection.state).toBe(ConnectionState.Connecting)
    clock.tick(1)
    await settle(clock)
    expect(connection.state).toBe(ConnectionState.Reconnecting)
    silent = false
    await settle(clock, 100)
    expect(connection.state).toBe(ConnectionState.Open)
    await settle(clock, 5000)
    expect(connection.state).toBe(ConnectionState.Open)
  })

  it.each(['close', 'network'])('opens again when a %s ends the wait for a welcome', async how => {
    const { server, clock, connection } = setup({}, { ackTimeout: 5000 })
    let silent = true
    const connect = server.hub.connect.bind(server.hub)
    vi.spyOn(server.hub, 'connect').mockImplementation(() => {
      const transport = connect()
      if (silent) transport.onMessage = () => () => {}
      silent = false
      return transport
    })
    connection.connect()
    await settle(clock)
    expect(server.sent('hello')).toHaveLength(1)
    // The new handshake starts before the old one ends.
    if (how === 'close') {
      connection.close()
      connection.connect()
    } else {
      server.network.set('offline')
      server.network.set('online')
    }
    await settle(clock)
    expect(connection.state).toBe(ConnectionState.Open)
  })

  it('gives each handshake its own time for the welcome', async () => {
    const { server, clock, connection } = setup({}, { ackTimeout: 5000 })
    connection.connect()
    await settle(clock)
    await settle(clock, 4000)
    const connect = server.hub.connect.bind(server.hub)
    vi.spyOn(server.hub, 'connect').mockImplementation(() => {
      const transport = connect()
      transport.onMessage = () => () => {}
      return transport
    })
    server.peer.close(1011, 'restart')
    await settle(clock, 100)
    expect(connection.state).toBe(ConnectionState.Connecting)
    // The time of the first hello ends here.
    await settle(clock, 1000)
    expect(connection.state).toBe(ConnectionState.Connecting)
    connection.close()
  })

  it('ignores the messages and the close of an old transport', async () => {
    const { server, clock, connection } = setup()
    const late: (() => void)[] = []
    const connect = server.hub.connect.bind(server.hub)
    vi.spyOn(server.hub, 'connect').mockImplementation(() => {
      const transport = connect()
      const { onMessage, onClose } = transport
      transport.onMessage = listener => {
        late.push(() => listener(feed('a', 'c9')))
        return onMessage.call(transport, listener)
      }
      transport.onClose = listener => {
        late.push(() => listener({ code: 1006, reason: 'late', wasClean: false }))
        return onClose.call(transport, listener)
      }
      return transport
    })
    const feeds: string[] = []
    connection.onFeed('a', message => feeds.push(message.cursor))
    connection.connect()
    await settle(clock)
    server.peer.close(1011, 'restart')
    await settle(clock, 100)
    expect(connection.state).toBe(ConnectionState.Open)
    expect(late).toHaveLength(4)
    for (const run of late.slice(0, 2)) run()
    expect(feeds).toEqual([])
    expect(connection.state).toBe(ConnectionState.Open)
  })

  it('closes the transport on close(), and does not reconnect', async () => {
    const { server, clock, connection } = setup()
    connection.connect()
    await settle(clock)
    connection.close()
    await settle(clock, 10_000)
    expect(connection.state).toBe(ConnectionState.Closed)
    expect(server.hub.connections).toBe(0)
  })

  it('closes a transport that opens after close(), so no socket stays open', async () => {
    const server = new FakeServer()
    let release = () => {}
    const gate = new Promise<void>(resolve => (release = resolve))
    const connection = new Connection({
      transport: () => {
        const real = server.hub.connect()
        let open = false
        // A socket in CONNECTING: isOpen is false until open() resolves, and close() does nothing.
        return {
          get isOpen() {
            return open && real.isOpen
          },
          async open() {
            await gate
            await real.open()
            open = true
          },
          send: message => real.send(message),
          close: (code, reason) => {
            if (open) real.close(code, reason)
          },
          onMessage: listener => real.onMessage(listener),
          onClose: listener => real.onClose(listener),
        }
      },
      clock: server.clock,
      network: server.network,
    })
    connection.connect()
    await settle(server.clock)
    connection.close()
    release()
    await settle(server.clock)
    expect(server.hub.connections).toBe(0)
  })

  it('can connect again after close()', async () => {
    const { clock, connection } = setup()
    connection.connect()
    await settle(clock)
    connection.close()
    connection.connect()
    await settle(clock)
    expect(connection.state).toBe(ConnectionState.Open)
  })
})

describe('Connection rooms', () => {
  it('joins a room, and resolves when the server acks', async () => {
    const { server, clock, connection } = setup()
    connection.connect()
    const joined = connection.join('note:1')
    await settle(clock)
    await joined
    expect(server.sent('join')).toEqual([expect.objectContaining({ room: 'note:1' })])
    expect(connection.rooms).toEqual(['note:1'])
  })

  it('joins again after a reconnect, with the last cursor of the room', async () => {
    const { server, clock, connection } = setup()
    connection.connect()
    void connection.join('note:1')
    await settle(clock)
    server.push(feed('note:1', 'c7'))
    await settle(clock)
    server.peer.close(1011, 'restart')
    await settle(clock, 1000)
    const joins = server.sent('join')
    expect(joins).toHaveLength(2)
    expect(joins[1]).toEqual(expect.objectContaining({ room: 'note:1', since: 'c7' }))
  })

  it('leaves a room, and does not join it again after a reconnect', async () => {
    const { server, clock, connection } = setup()
    connection.connect()
    void connection.join('note:1')
    await settle(clock)
    const left = connection.leave('note:1')
    await settle(clock)
    await left
    expect(server.sent('leave')).toEqual([expect.objectContaining({ room: 'note:1' })])
    server.peer.close(1011, 'restart')
    await settle(clock, 1000)
    expect(server.sent('join')).toHaveLength(1)
    expect(connection.rooms).toEqual([])
  })

  it('keeps the since cursor until the replay comes, so a drop after the join ack loses no op', async () => {
    const { server, clock, connection } = setup({
      // The server acks with its head cursor first, and sends the replay after the ack.
      onJoin: (_room, since) => (since === undefined ? { cursor: 'c5' } : { cursor: 'c9' }),
    })
    connection.connect()
    void connection.join('note:1')
    await settle(clock)
    expect(connection.cursor('note:1')).toBe('c5')
    server.push(feed('note:1', 'c7'))
    await settle(clock)
    server.peer.close(1011, 'restart')
    await settle(clock, 1000)
    // The second join got the ack with c9. The socket drops before the replay of c8 and c9.
    expect(connection.cursor('note:1')).toBe('c7')
    server.peer.close(1011, 'restart')
    await settle(clock, 1000)
    expect(server.sent('join').map(j => j.since)).toEqual([undefined, 'c7', 'c7'])
  })

  it('rejects the waiters of a forbidden join, and sends the join again at the next join()', async () => {
    let refuse = true
    const { server, clock, connection } = setup({
      onJoin: (): JoinAnswer => (refuse ? { error: 'forbidden' } : {}),
    })
    connection.connect()
    await settle(clock)
    const first = connection.join('note:1').catch((error: unknown) => error)
    await settle(clock)
    expect(await first).toBeInstanceOf(ProtocolError)
    refuse = false
    const second = connection.join('note:1')
    await settle(clock)
    await second
    expect(server.sent('join')).toHaveLength(2)
  })

  it('rejects the waiters of a join that gets a server error, and can join again', async () => {
    let error = true
    const { server, clock, connection } = setup({
      onJoin: (): JoinAnswer => (error ? { error: 'rate-limited' } : {}),
    })
    connection.connect()
    await settle(clock)
    const first = connection.join('note:1').catch((e: unknown) => e)
    await settle(clock)
    expect(await first).toBeInstanceOf(NetworkError)
    error = false
    const second = connection.join('note:1')
    await settle(clock)
    await second
    expect(server.sent('join')).toHaveLength(2)
    expect(connection.state).toBe(ConnectionState.Open)
  })

  it('tells the refusal listeners that the server removed it, and can join again', async () => {
    const { server, clock, connection } = setup({ onJoin: () => ({ cursor: 'c5' }) })
    const events: string[] = []
    connection.onRefusal('note:1', error => events.push(`${error.name} ${error.code}`))
    connection.onRefusal('note:2', () => events.push('note:2'))
    connection.connect()
    connection.retain('note:1')
    await settle(clock)
    server.push({ type: 'error', code: 'forbidden', room: 'note:1', message: 'No.' })
    await settle(clock, 5000)
    expect(events).toEqual(['ProtocolError forbidden'])
    // It does not join by itself: the server would refuse it again.
    expect(server.sent('join')).toHaveLength(1)
    const again = connection.join('note:1')
    await settle(clock)
    await again
    expect(server.sent('join').map(j => j.since)).toEqual([undefined, 'c5'])
  })

  it('joins a held room again after the backoff when the server could not check it', async () => {
    const { server, clock, connection } = setup()
    connection.connect()
    connection.retain('note:1')
    await settle(clock)
    server.push({ type: 'error', code: 'internal', room: 'note:1', message: 'Internal error.' })
    await settle(clock)
    expect(server.sent('join')).toHaveLength(1)
    await settle(clock, 1000)
    expect(server.sent('join')).toHaveLength(2)
  })

  it('stays in the room after an error that names a document, or no room', async () => {
    const { server, clock, connection } = setup()
    const refused = vi.fn()
    connection.onRefusal('note:1', refused)
    connection.connect()
    connection.retain('note:1')
    await settle(clock)
    server.push({ type: 'error', code: 'forbidden', room: 'note:1', doc: 'body', message: 'No.' })
    server.push({ type: 'error', code: 'forbidden', message: 'No.' })
    await settle(clock)
    await connection.join('note:1')
    expect(refused).not.toHaveBeenCalled()
    expect(server.sent('join')).toHaveLength(1)
  })

  it('tells the refusal listeners about a refused join, also a late listener', async () => {
    const { server, clock, connection } = setup({ onJoin: () => ({ error: 'forbidden' }) })
    const codes: string[] = []
    connection.onRefusal('note:1', error => codes.push(`first ${error.code}`))
    connection.connect()
    connection.retain('note:1')
    await settle(clock)
    connection.onRefusal('note:1', error => codes.push(`late ${error.code}`))
    await settle(clock)
    expect(codes).toEqual(['first forbidden', 'late forbidden'])
    server.options.onJoin = () => ({})
    void connection.join('note:1')
    await settle(clock)
    const stop = connection.onRefusal('note:1', () => codes.push('joined'))
    await settle(clock)
    stop()
    expect(codes).toHaveLength(2)
  })

  it('keeps the waiters of a join over a drop, and resolves them after the reconnect', async () => {
    const { server, clock, connection } = setup({ onJoin: () => 'none' })
    connection.connect()
    await settle(clock)
    let joined = false
    void connection.join('note:1').then(() => (joined = true))
    await settle(clock)
    server.options.onJoin = () => ({})
    server.peer.close(1006, 'drop')
    await settle(clock, 1000)
    expect(joined).toBe(true)
  })

  it('takes the ack cursor of a reset join, and tells the reset listeners first', async () => {
    let reset = false
    const { server, clock, connection } = setup({
      onJoin: (_room, since) =>
        since === undefined ? { cursor: 'c5' } : { cursor: 'c1764759600000044', reset },
    })
    const events: string[] = []
    connection.onJoin('note:1', () => events.push('join'))
    connection.onReset('note:1', () => events.push(`reset ${connection.cursor('note:1')}`))
    connection.connect()
    void connection.join('note:1')
    await settle(clock)
    server.peer.close(1011, 'restart')
    await settle(clock, 1000)
    // A join with since and no reset keeps since until the replay.
    expect(connection.cursor('note:1')).toBe('c5')
    reset = true
    server.peer.close(1011, 'restart')
    await settle(clock, 1000)
    expect(connection.cursor('note:1')).toBe('c1764759600000044')
    expect(events).toEqual(['join', 'join', 'reset c1764759600000044', 'join'])
    server.peer.close(1011, 'restart')
    await settle(clock, 1000)
    expect(server.sent('join').map(j => j.since)).toEqual([
      undefined,
      'c5',
      'c5',
      'c1764759600000044',
    ])
  })

  it('joins a held room again with backoff after a join error, while the connection stays open', async () => {
    let errors = 2
    const { server, clock, connection } = setup({
      onJoin: (): JoinAnswer => (errors-- > 0 ? { error: 'rate-limited' } : {}),
    })
    connection.retain('note:1')
    connection.connect()
    await settle(clock)
    expect(server.sent('join')).toHaveLength(1)
    await settle(clock, 100)
    expect(server.sent('join')).toHaveLength(2)
    await settle(clock, 200)
    expect(server.sent('join')).toHaveLength(3)
    let joined = false
    void connection.join('note:1').then(() => (joined = true))
    await settle(clock, 5000)
    expect(joined).toBe(true)
    expect(server.sent('join')).toHaveLength(3)
    expect(server.sent('hello')).toHaveLength(1)
  })

  it('starts the join backoff again after a join that worked', async () => {
    let errors = 2
    const { server, clock, connection } = setup({
      onJoin: (): JoinAnswer => (errors-- > 0 ? { error: 'rate-limited' } : {}),
    })
    connection.retain('note:1')
    connection.connect()
    await settle(clock)
    await settle(clock, 100)
    await settle(clock, 200)
    expect(server.sent('join')).toHaveLength(3)
    errors = 1
    server.peer.close(1011, 'restart')
    await settle(clock, 100)
    expect(server.sent('join')).toHaveLength(4)
    await settle(clock, 100)
    expect(server.sent('join')).toHaveLength(5)
  })

  it('joins a held room again after a join with no answer in time', async () => {
    let silent = 1
    const { server, clock, connection } = setup(
      { onJoin: (): JoinAnswer => (silent-- > 0 ? 'none' : {}) },
      { ackTimeout: 1000, heartbeatInterval: 0 },
    )
    connection.retain('note:1')
    connection.connect()
    await settle(clock)
    await settle(clock, 1000)
    await settle(clock, 100)
    expect(server.sent('join')).toHaveLength(2)
    expect(server.sent('hello')).toHaveLength(1)
    expect(connection.state).toBe(ConnectionState.Open)
  })

  it('does not join a held room again after a forbidden join, nor a room that is not held', async () => {
    const { server, clock, connection } = setup({
      onJoin: (room): JoinAnswer => ({ error: room === 'secret' ? 'forbidden' : 'internal' }),
    })
    connection.retain('secret')
    connection.connect()
    await settle(clock)
    void connection.join('note:1').catch(() => {})
    await settle(clock, 5000)
    expect(server.sent('join').map(j => j.room)).toEqual(['secret', 'note:1'])
  })

  it('stops the join retry of a held room when the last holder releases it', async () => {
    const { server, clock, connection } = setup({
      onJoin: (): JoinAnswer => ({ error: 'internal' }),
    })
    const release = connection.retain('note:1')
    connection.connect()
    await settle(clock)
    release()
    await settle(clock, 5000)
    expect(server.sent('join')).toHaveLength(1)
  })

  it('joins the per-user room after the welcome when joinUserRoom is set', async () => {
    const { server, clock, connection } = setup({ user: 'u1' }, { joinUserRoom: true })
    connection.connect()
    await settle(clock)
    expect(server.sent('join')).toEqual([expect.objectContaining({ room: 'user:u1' })])
  })
})

describe('Connection subscriptions', () => {
  it('gives each feed of a room to its subscribers only', async () => {
    const { server, clock, connection } = setup()
    connection.connect()
    const a: FeedMessage[] = []
    const b: FeedMessage[] = []
    connection.onFeed('note:1', m => a.push(m))
    const stop = connection.onFeed('note:2', m => b.push(m))
    await settle(clock)
    server.push(feed('note:1', 'c1'))
    server.push(feed('note:2', 'c2'))
    await settle(clock)
    stop()
    server.push(feed('note:2', 'c3'))
    await settle(clock)
    expect(a.map(m => m.cursor)).toEqual(['c1'])
    expect(b.map(m => m.cursor)).toEqual(['c2'])
  })

  it('gives messages by type to onMessage listeners', async () => {
    const { server, clock, connection } = setup()
    connection.connect()
    const updates: string[] = []
    connection.onMessage('doc-update', m => updates.push(m.update))
    await settle(clock)
    server.push({ type: 'doc-update', room: 'r', doc: 'd', update: 'AAEC' })
    await settle(clock)
    expect(updates).toEqual(['AAEC'])
  })

  it('never gives a frame that is not valid to a subscriber, and reconnects', async () => {
    const { server, clock, connection } = setup()
    connection.connect()
    const got: FeedMessage[] = []
    connection.onFeed('note:1', m => got.push(m))
    await settle(clock)
    // A feed with a resource that has no id: the transport parses it and closes with 1007.
    server.peer.send({
      type: 'feed',
      room: 'note:1',
      cursor: 'c1',
      ops: [{ op: 'upsert', document: { data: { type: 'note' } } }],
    } as unknown as FeedMessage)
    await settle(clock)
    expect(got).toEqual([])
    expect(connection.state).toBe(ConnectionState.Reconnecting)
  })

  it('gives a message to each listener when one listener throws, and reports the error', async () => {
    const errors: unknown[] = []
    const { server, clock, connection } = setup({}, { onError: error => errors.push(error) })
    connection.connect()
    const got: string[] = []
    connection.onMessage('doc-update', () => {
      throw new Error('bad update')
    })
    connection.onMessage('doc-update', m => got.push(m.update))
    const feeds: string[] = []
    connection.onFeed('note:1', () => {
      throw new Error('bad feed')
    })
    connection.onFeed('note:1', m => feeds.push(m.cursor))
    await settle(clock)
    server.push({ type: 'doc-update', room: 'r', doc: 'd', update: 'AAEC' })
    server.push(feed('note:1', 'c1'))
    await settle(clock)
    expect(got).toEqual(['AAEC'])
    expect(feeds).toEqual(['c1'])
    expect(errors.map(e => (e as Error).message)).toEqual(['bad update', 'bad feed'])
    expect(connection.state).toBe(ConnectionState.Open)
  })

  it('sends local messages with send()', async () => {
    const { server, clock, connection } = setup()
    connection.connect()
    await settle(clock)
    connection.send({ type: 'awareness', room: 'r', state: { typing: true } })
    await settle(clock)
    expect(server.sent('awareness')).toHaveLength(1)
  })
})

describe('Connection writes', () => {
  const op = { op: 'delete' as const, ref: { type: 'note', id: '1' } }

  it('resolves with the ack', async () => {
    const { clock, connection } = setup()
    connection.connect()
    await settle(clock)
    const result = connection.write('w1', 'note:1', op)
    await settle(clock)
    await expect(result).resolves.toEqual({ status: 'ack', ack: { type: 'ack', ref: 'w1' } })
  })

  it('resolves with the reject', async () => {
    const { clock, connection } = setup({
      onWrite: () => ({ status: 422, errors: [{ title: 'Invalid' }] }),
    })
    connection.connect()
    await settle(clock)
    const result = connection.write('w1', 'note:1', op)
    await settle(clock)
    await expect(result).resolves.toEqual({
      status: 'reject',
      reject: { type: 'reject', ref: 'w1', status: 422, errors: [{ title: 'Invalid' }] },
    })
  })

  it('makes a forbidden error a 403 reject', async () => {
    const { server, clock, connection } = setup({ onWrite: () => 'none' })
    connection.connect()
    await settle(clock)
    const result = connection.write('w1', 'note:1', op)
    await settle(clock)
    server.push({ type: 'error', ref: 'w1', code: 'forbidden', message: 'no' })
    await settle(clock)
    await expect(result).resolves.toEqual({
      status: 'reject',
      reject: {
        type: 'reject',
        ref: 'w1',
        status: 403,
        errors: [{ status: '403', code: 'forbidden', detail: 'no' }],
      },
    })
  })

  it('fails with a NetworkError when the connection is not open', async () => {
    const { connection } = setup()
    await expect(connection.write('w1', 'note:1', op)).rejects.toBeInstanceOf(NetworkError)
  })

  it('fails with a NetworkError when the transport cannot send', async () => {
    const { server, clock, connection } = setup()
    let broken = false
    const connect = server.hub.connect.bind(server.hub)
    vi.spyOn(server.hub, 'connect').mockImplementation(() => {
      const transport = connect()
      const send = transport.send.bind(transport)
      transport.send = message => {
        if (broken) throw new Error('the socket closes now')
        send(message)
      }
      return transport
    })
    connection.connect()
    await settle(clock)
    broken = true
    await expect(connection.write('w1', 'a', op)).rejects.toBeInstanceOf(NetworkError)
    expect(() => connection.send({ type: 'awareness', room: 'a', state: null })).toThrow(
      NetworkError,
    )
  })

  it('fails with a NetworkError when the connection drops before the answer', async () => {
    const { clock, connection } = setup({ onWrite: () => 'drop' })
    connection.connect()
    await settle(clock)
    const result = connection.write('w1', 'note:1', op)
    const caught = result.catch((error: unknown) => error)
    await settle(clock)
    expect(await caught).toBeInstanceOf(NetworkError)
  })

  it('fails with a NetworkError on a rate-limited error, so the caller retries', async () => {
    const { server, clock, connection } = setup({ onWrite: () => 'none' })
    connection.connect()
    await settle(clock)
    const caught = connection.write('w1', 'note:1', op).catch((error: unknown) => error)
    await settle(clock)
    server.push({ type: 'error', ref: 'w1', code: 'rate-limited', message: 'slow down' })
    await settle(clock)
    expect(await caught).toBeInstanceOf(NetworkError)
  })
})

describe('Connection server limits', () => {
  it('reconnects after a close with 1013, as after each drop', async () => {
    const { server, clock, connection } = setup()
    connection.connect()
    await settle(clock)
    server.peer.close(1013, 'try again later')
    await settle(clock)
    expect(connection.state).toBe(ConnectionState.Reconnecting)
    await settle(clock, 1000)
    expect(connection.state).toBe(ConnectionState.Open)
    expect(server.sent('hello')).toHaveLength(2)
  })
})

describe('Connection timeouts and heartbeat', () => {
  const op: StoreOp = { op: 'delete', ref: { type: 'note', id: '1' } }

  it('fails a write with a NetworkError when no answer comes in the ack timeout', async () => {
    const { clock, connection } = setup({ onWrite: () => 'none' }, { ackTimeout: 5000 })
    connection.connect()
    await settle(clock)
    const caught = connection.write('w1', 'note:1', op).catch((error: unknown) => error)
    await settle(clock, 4999)
    let done = false
    void caught.then(() => (done = true))
    await settle(clock)
    expect(done).toBe(false)
    await settle(clock, 1)
    expect(await caught).toBeInstanceOf(NetworkError)
    expect(connection.state).toBe(ConnectionState.Open)
  })

  it('does not let the timer of a first send fail a resend with the same id', async () => {
    const { server, clock, connection } = setup({ onWrite: () => 'none' }, { ackTimeout: 5000 })
    connection.connect()
    await settle(clock)
    const first = connection.write('w1', 'note:1', op).catch((error: unknown) => error)
    await settle(clock, 3000)
    // The drop fails the first send. Its timer would end 2 seconds from now.
    server.peer.close(1011, 'restart')
    await settle(clock, 100)
    expect(await first).toBeInstanceOf(NetworkError)
    expect(connection.state).toBe(ConnectionState.Open)
    const answers: unknown[] = []
    void connection.write('w1', 'note:1', op).then(
      answer => answers.push(answer),
      (error: unknown) => answers.push(error),
    )
    await settle(clock, 2500)
    expect(answers).toEqual([])
    server.push({ type: 'ack', ref: 'w1' })
    await settle(clock)
    expect(answers).toEqual([{ status: 'ack', ack: { type: 'ack', ref: 'w1' } }])
  })

  it('resolves ping when the pong comes', async () => {
    const { server, clock, connection } = setup()
    connection.connect()
    await settle(clock)
    const pong = connection.ping()
    await settle(clock)
    await expect(pong).resolves.toBeUndefined()
    expect(server.sent('ping')).toHaveLength(1)
  })

  it('sends a ping after each heartbeat interval while open', async () => {
    const { server, clock, connection } = setup({}, { heartbeatInterval: 10_000 })
    connection.connect()
    await settle(clock)
    expect(server.sent('ping')).toHaveLength(0)
    await settle(clock, 10_000)
    expect(server.sent('ping')).toHaveLength(1)
    await settle(clock, 10_000)
    expect(server.sent('ping')).toHaveLength(2)
    expect(connection.state).toBe(ConnectionState.Open)
  })

  it('goes to Reconnecting when a heartbeat gets no pong in the ack timeout', async () => {
    const { server, clock, connection } = setup({}, { heartbeatInterval: 10_000, ackTimeout: 2000 })
    connection.connect()
    await settle(clock)
    server.options.ignorePing = true
    await settle(clock, 10_000)
    expect(connection.state).toBe(ConnectionState.Open)
    await settle(clock, 2000)
    expect(connection.state).toBe(ConnectionState.Reconnecting)
  })

  it('stops the heartbeat when the connection closes', async () => {
    const { server, clock, connection } = setup({}, { heartbeatInterval: 10_000 })
    connection.connect()
    await settle(clock)
    expect(clock.pending).toBe(1)
    connection.close()
    expect(clock.pending).toBe(0)
    await settle(clock, 30_000)
    expect(server.sent('ping')).toHaveLength(0)
  })
})

describe('Connection room holds', () => {
  it('leaves a held room only when the last holder releases it', async () => {
    const { server, clock, connection } = setup()
    connection.connect()
    await settle(clock)
    const releaseA = connection.retain('note:1')
    const releaseB = connection.retain('note:1')
    await settle(clock)
    expect(server.sent('join')).toHaveLength(1)
    releaseA()
    releaseA()
    await settle(clock)
    expect(server.sent('leave')).toHaveLength(0)
    releaseB()
    await settle(clock)
    expect(server.sent('leave')).toEqual([expect.objectContaining({ room: 'note:1' })])
  })

  it('counts the holders of each room, and tells the listeners of each change', () => {
    const { connection } = setup()
    const changes: string[] = []
    const stop = connection.onHoldersChange(room => changes.push(room))
    expect(connection.holders('note:1')).toBe(0)
    const releaseA = connection.retain('note:1')
    const releaseB = connection.retain('note:1')
    connection.retain('note:2')
    expect(connection.holders('note:1')).toBe(2)
    releaseA()
    releaseA()
    expect(connection.holders('note:1')).toBe(1)
    releaseB()
    expect(connection.holders('note:1')).toBe(0)
    expect(changes).toEqual(['note:1', 'note:1', 'note:2', 'note:1', 'note:1'])
    stop()
    connection.retain('note:3')
    expect(changes).toHaveLength(5)
  })

  it('gives the error of a late join listener to onError', async () => {
    const errors: unknown[] = []
    const { clock, connection } = setup({}, { onError: error => errors.push(error) })
    connection.connect()
    void connection.join('a')
    await settle(clock)
    connection.onJoin('a', () => {
      throw new Error('bad listener')
    })
    await settle(clock)
    expect(errors).toEqual([new Error('bad listener')])
  })

  it('calls the join listeners of a room after each join ack, also after a reconnect', async () => {
    const { server, clock, connection } = setup()
    const joins: string[] = []
    connection.onJoin('note:1', () => joins.push(connection.session ?? ''))
    connection.retain('note:1')
    connection.connect()
    await settle(clock)
    expect(joins).toEqual(['s1'])
    server.peer.close(1006, 'drop')
    await settle(clock, 1000)
    expect(joins).toEqual(['s1', 's2'])
  })
})
