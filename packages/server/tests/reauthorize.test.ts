// `reauthorize`: the server asks again for the join right of the sessions in a room, and removes
// the sessions that lost it (ADR 0045).
import { afterEach, describe, expect, it } from 'vitest'
import type { ClientTransport, ServerMessage } from '@dovetail-ts/protocol'
import { FakeHub } from '../../test-support/src/index.ts'
import { MemoryServerBus, createDovetailServer } from '../src/index.ts'
import type {
  DocPersistence,
  DovetailServer,
  DovetailServerOptions,
  ServerBus,
} from '../src/index.ts'

const ROOM = 'note:1'
const servers: DovetailServer[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

const pause = () => new Promise(resolve => setTimeout(resolve, 20))

/** A promise, and the function that resolves it. */
function gate<T = void>() {
  let open: (value: T) => void = () => {}
  const opened = new Promise<T>(resolve => (open = resolve))
  return { opened, open }
}

/** A server whose `authorize` hook refuses each user in `refused`. */
function setup(options: DovetailServerOptions = {}) {
  const hub = new FakeHub()
  const refused = new Set<string>()
  const errors: unknown[] = []
  const server = createDovetailServer({
    authenticate: token => ({ id: token ?? '' }),
    authorize: user => !refused.has(user?.id ?? ''),
    onError: error => errors.push(error),
    ...options,
  })
  servers.push(server)
  hub.onConnection(peer => server.accept(peer))

  /** A client of the user `token`, with each message that it got. */
  const client = async (token: string, rooms: string[] = [ROOM], versions = [1]) => {
    const transport: ClientTransport = hub.connect()
    const inbox: ServerMessage[] = []
    transport.onMessage(message => inbox.push(message))
    await transport.open()
    transport.send({ type: 'hello', versions, token })
    rooms.forEach((room, i) => transport.send({ type: 'join', id: `j${i}`, room }))
    await pause()
    const welcome = inbox[0]
    const session = welcome?.type === 'welcome' ? welcome.session : ''
    return {
      session,
      send: transport.send.bind(transport),
      /** The messages since the last call. The server first ends each frame that it has. */
      take: async () => {
        await pause()
        transport.send({ type: 'ping', id: 'take' })
        await expect.poll(() => inbox.some(isPong), { interval: 5 }).toBe(true)
        return inbox.splice(0).filter(message => !isPong(message))
      },
    }
  }
  return { hub, server, refused, errors, client }
}

const isPong = (message: ServerMessage) => message.type === 'pong'

const removal = (room = ROOM) => ({
  type: 'error',
  code: 'forbidden',
  room,
  message: 'You cannot read this room now.',
})

const note = { data: { type: 'note', id: '1', attributes: { title: 'Plan' } } }

describe('reauthorize', () => {
  it('removes a session that lost the join right, and tells its client', async () => {
    const { server, refused, client } = setup()
    const ana = await client('ana')
    await ana.take()
    refused.add('ana')
    expect(await server.reauthorize({ room: ROOM })).toBe(1)
    expect(await ana.take()).toEqual([removal()])
  })

  it('sends nothing of the room to a removed session', async () => {
    const { server, refused, client } = setup({ signals: true })
    const ana = await client('ana', [ROOM], [1, 2])
    const bo = await client('bo', [ROOM], [1, 2])
    refused.add('ana')
    await server.reauthorize({ room: ROOM })
    await ana.take()
    server.publish(ROOM, note)
    await server.writeDoc(ROOM, 'body', new Uint8Array([1]))
    bo.send({ type: 'doc-update', room: ROOM, doc: 'body', update: 'AAEC' })
    bo.send({ type: 'awareness', room: ROOM, state: { typing: true } })
    bo.send({ type: 'signal', id: 'g1', room: ROOM, to: ana.session, data: {} })
    await bo.take()
    expect(await ana.take()).toEqual([])
    ana.send({ type: 'doc-sync', room: ROOM, doc: 'body', step: 1, stateVector: 'AA==' })
    expect(await ana.take()).toMatchObject([{ type: 'error', code: 'not-joined' }])
  })

  it('keeps the sessions that have the right, and removes the awareness of the others', async () => {
    const { server, refused, client } = setup()
    const ana = await client('ana')
    const bo = await client('bo')
    ana.send({ type: 'awareness', room: ROOM, state: { typing: true } })
    await bo.take()
    refused.add('ana')
    await server.reauthorize({ room: ROOM })
    server.publish(ROOM, note)
    expect(await bo.take()).toMatchObject([
      { type: 'awareness', clientId: ana.session, state: null },
      { type: 'feed', room: ROOM },
    ])
  })

  it('checks each room of a user, and no other user', async () => {
    const asked: string[] = []
    const open = new Set(['note:1', 'note:2'])
    const { server, client } = setup({
      authorize: (user, room) => {
        asked.push(`${user?.id} ${room}`)
        return open.has(room)
      },
    })
    const ana = await client('ana', ['note:1', 'note:2'])
    const tab = await client('ana', ['note:2'])
    await client('bo', ['note:1', 'note:2'])
    await ana.take()
    await tab.take()
    asked.length = 0
    open.delete('note:2')
    expect(await server.reauthorize({ user: 'ana' })).toBe(2)
    expect(asked.sort()).toEqual(['ana note:1', 'ana note:2', 'ana note:2'])
    expect(await ana.take()).toEqual([removal('note:2')])
    expect(await tab.take()).toEqual([removal('note:2')])
  })

  it('checks one user in one room', async () => {
    const { server, refused, client } = setup()
    await client('ana', ['note:1', 'note:2'])
    await client('bo')
    refused.add('ana').add('bo')
    expect(await server.reauthorize({ room: 'note:1', user: 'ana' })).toBe(1)
    expect(await server.reauthorize({ room: 'note:1' })).toBe(1)
    expect(await server.reauthorize({ user: 'ana' })).toBe(1)
  })

  it('refuses a call with no room and no user', async () => {
    const { server } = setup()
    // The types refuse it, but a JavaScript host can send it.
    const target = {} as { room: string }
    await expect(server.reauthorize(target)).rejects.toThrow('a room or a user')
  })

  it('asks the room guards of the modules too', async () => {
    const { server, client } = setup()
    let open = true
    server.guard((_user, room) => (room === ROOM ? open : undefined))
    const ana = await client('ana')
    await ana.take()
    open = false
    expect(await server.reauthorize({ room: ROOM })).toBe(1)
    expect(await ana.take()).toEqual([removal()])
  })

  it('lets a removed session join again when it gets the right back', async () => {
    const { server, refused, client } = setup()
    const ana = await client('ana')
    refused.add('ana')
    await server.reauthorize({ user: 'ana' })
    refused.clear()
    await ana.take()
    ana.send({ type: 'join', id: 'again', room: ROOM })
    await ana.take()
    server.publish(ROOM, note)
    expect(await ana.take()).toMatchObject([{ type: 'feed' }])
  })

  it('removes a session with an internal error when the hook throws', async () => {
    let broken = false
    const { server, errors, client } = setup({
      authorize: () => {
        if (broken) throw new Error('the database is down')
        return true
      },
    })
    const ana = await client('ana')
    await ana.take()
    broken = true
    expect(await server.reauthorize({ room: ROOM })).toBe(1)
    expect(errors).toEqual([new Error('the database is down')])
    expect(await ana.take()).toEqual([
      { type: 'error', code: 'internal', room: ROOM, message: 'Internal error.' },
    ])
  })

  it('refuses a join that was in work with the old right', async () => {
    const first = gate<boolean>()
    const answers = [first.opened, Promise.resolve(false)]
    const { server, client } = setup({ authorize: () => answers.shift() ?? false })
    const ana = await client('ana')
    // The hook read the old right, and its answer comes after the check.
    expect(await server.reauthorize({ room: ROOM })).toBe(0)
    first.open(true)
    expect((await ana.take()).at(-1)).toMatchObject({ type: 'error', ref: 'j0', code: 'forbidden' })
    server.publish(ROOM, note)
    expect(await ana.take()).toEqual([])
  })

  it('does not send a document whose load was in work at the removal', async () => {
    const loaded = gate()
    const docs: DocPersistence = {
      append: () => {},
      load: async () => {
        await loaded.opened
        return ['AAEC']
      },
    }
    const { server, refused, client } = setup({ docs })
    const ana = await client('ana')
    await ana.take()
    ana.send({ type: 'doc-sync', room: ROOM, doc: 'body', step: 1, stateVector: 'AA==' })
    await pause()
    refused.add('ana')
    await server.reauthorize({ room: ROOM })
    loaded.open()
    expect(await ana.take()).toEqual([removal()])
  })

  it('does not wait for a frame in work, so a host can call it in handleWrite', async () => {
    const world = setup({
      handleWrite: async () => {
        world.refused.add('ana')
        await world.server.reauthorize({ room: ROOM })
        return { ok: true }
      },
    })
    const ana = await world.client('ana')
    await ana.take()
    ana.send({ type: 'write', id: 'w1', room: ROOM, op: { op: 'upsert', document: note } })
    expect(await ana.take()).toMatchObject([removal(), { type: 'ack', ref: 'w1' }])
  })

  it('checks the sessions of the other servers on the bus', async () => {
    const bus = new MemoryServerBus()
    const a = setup({ bus })
    const b = setup({ bus })
    const ana = await b.client('ana')
    const bo = await b.client('bo')
    await ana.take()
    await bo.take()
    b.refused.add('ana')
    // The count has the sessions of this server only.
    expect(await a.server.reauthorize({ room: ROOM })).toBe(0)
    expect(await ana.take()).toEqual([removal()])
    expect(await bo.take()).toEqual([])
  })

  it('rejects when the bus fails, after the check of its own sessions', async () => {
    const bus: ServerBus = {
      publish: message => {
        if (message.type === 'reauthorize') throw new Error('the bus is down')
      },
      subscribe: () => () => {},
    }
    const { server, refused, client } = setup({ bus })
    const ana = await client('ana')
    await ana.take()
    refused.add('ana')
    await expect(server.reauthorize({ room: ROOM })).rejects.toThrow('the bus is down')
    expect(await ana.take()).toEqual([removal()])
  })
})

describe('the error of a refused doc message', () => {
  it('names the room and the document', async () => {
    const { client } = setup({ authorize: (_user, _room, action) => action === 'join' })
    const ana = await client('ana')
    await ana.take()
    ana.send({ type: 'doc-update', room: ROOM, doc: 'body', update: 'AAEC' })
    ana.send({ type: 'doc-sync', room: 'note:2', doc: 'body', step: 1, stateVector: 'AA==' })
    expect(await ana.take()).toMatchObject([
      { type: 'error', code: 'forbidden', room: ROOM, doc: 'body' },
      { type: 'error', code: 'not-joined', room: 'note:2', doc: 'body' },
    ])
  })

  it('does not name the room of a refused awareness state, which is not a removal', async () => {
    const { client } = setup({ authorizeAwareness: () => false })
    const ana = await client('ana')
    await ana.take()
    ana.send({ type: 'awareness', room: ROOM, state: { typing: true } })
    const [error] = await ana.take()
    expect(error).toMatchObject({ type: 'error', code: 'forbidden' })
    expect(error).not.toHaveProperty('room')
  })
})
