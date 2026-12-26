// PresenceRoom against the real server core on the in-page FakeHub.
import { describe, expect, it } from 'vitest'
import { JsonAwareness } from '@dovetail-ts/crdt'
import type { JsonObject } from '@dovetail-ts/crdt'
import type { ClientMessage } from '@dovetail-ts/protocol'
import { Connection, PresenceRoom, isHexColor, readPresence } from '../src/index.ts'
import type { PresenceRoomOptions, PresenceUser } from '../src/index.ts'
import { FakeClock, FakeHub, NetworkSwitch } from '../../test-support/src/index.ts'
import { createDovetailServer } from '../../server/src/server.ts'
import { settle } from './helpers.ts'

const ann: PresenceUser = { id: 'u1', name: 'Ann', color: '#ff0000' }
const bob: PresenceUser = {
  id: 'u2',
  name: 'Bob',
  color: '#0000ff',
  avatarUrl: 'https://example.com/bob.png',
}

function world() {
  const clock = new FakeClock()
  const network = new NetworkSwitch()
  const hub = new FakeHub({ clock, network })
  const server = createDovetailServer({ clock })
  const sent: ClientMessage[] = []
  hub.onConnection(peer => {
    peer.onMessage(message => sent.push(message))
    server.accept(peer)
  })
  const connect = () => {
    const connection = new Connection({ transport: () => hub.connect(), clock, network })
    connection.connect()
    return connection
  }
  const room = (user: PresenceUser, options: Partial<PresenceRoomOptions> = {}) => {
    const connection = connect()
    const presence = new PresenceRoom({ connection, room: 'board:1', user, clock, ...options })
    return { connection, presence }
  }
  const pointers = () =>
    sent.flatMap(m => (m.type === 'awareness' && m.state ? [m.state['pointer']] : []))
  return { clock, connect, room, pointers, sent }
}

describe('PresenceRoom', () => {
  it('starts online, and shows the other clients of the room as peers', async () => {
    const w = world()
    const a = w.room(ann)
    const b = w.room(bob)
    await settle(w.clock)
    expect(a.presence.state.self).toEqual({
      user: ann,
      status: 'online',
      typing: false,
      pointer: null,
      extra: {},
    })
    expect(a.presence.state.peers).toEqual([
      {
        clientId: b.connection.session,
        user: bob,
        status: 'online',
        typing: false,
        pointer: null,
        extra: {},
      },
    ])
    expect(b.presence.state.peers.map(p => p.user)).toEqual([ann])
  })

  it('tells the subscribers about each change, with a new state object', async () => {
    const w = world()
    const a = w.room(ann)
    const b = w.room(bob)
    await settle(w.clock)
    const states: unknown[] = []
    a.presence.subscribe(state => states.push(state))
    const before = a.presence.state
    b.presence.set({ mood: 'happy' })
    await settle(w.clock)
    expect(states.length).toBeGreaterThan(0)
    expect(a.presence.state).not.toBe(before)
    expect(a.presence.state.peers[0]?.extra).toEqual({ mood: 'happy' })
  })

  it('sends the first pointer at once, and then at most one in each throttle time', async () => {
    const w = world()
    const a = w.room(ann, { pointerThrottle: 100 })
    const b = w.room(bob)
    await settle(w.clock)
    a.presence.setPointer({ x: 1, y: 1 })
    a.presence.setPointer({ x: 2, y: 2 })
    a.presence.setPointer({ x: 3, y: 3 })
    expect(a.presence.state.self.pointer).toEqual({ x: 3, y: 3 })
    await settle(w.clock)
    expect(b.presence.state.peers[0]?.pointer).toEqual({ x: 1, y: 1 })
    await settle(w.clock, 100)
    expect(b.presence.state.peers[0]?.pointer).toEqual({ x: 3, y: 3 })
    expect(w.pointers().filter(p => p !== null)).toEqual([
      { x: 1, y: 1 },
      { x: 3, y: 3 },
    ])
  })

  it('goes away after the idle time, and comes back online at the next activity', async () => {
    const w = world()
    const a = w.room(ann, { awayAfter: 60_000 })
    const b = w.room(bob)
    await settle(w.clock)
    for (let t = 0; t < 59_999; t += 9_999) await settle(w.clock, Math.min(9_999, 59_999 - t))
    expect(a.presence.state.self.status).toBe('online')
    await settle(w.clock, 1)
    expect(a.presence.state.self.status).toBe('away')
    expect(b.presence.state.peers[0]?.status).toBe('away')
    a.presence.activity()
    await settle(w.clock)
    expect(b.presence.state.peers[0]?.status).toBe('online')
  })

  it('stops typing after the typing time, and each keystroke makes it longer', async () => {
    const w = world()
    const a = w.room(ann, { typingTimeout: 3000 })
    const b = w.room(bob)
    await settle(w.clock)
    a.presence.typing()
    await settle(w.clock, 2000)
    expect(b.presence.state.peers[0]?.typing).toBe(true)
    a.presence.typing()
    await settle(w.clock, 2000)
    expect(b.presence.state.peers[0]?.typing).toBe(true)
    await settle(w.clock, 1000)
    expect(b.presence.state.peers[0]?.typing).toBe(false)
    a.presence.typing()
    a.presence.stopTyping()
    await settle(w.clock)
    expect(b.presence.state.peers[0]?.typing).toBe(false)
  })

  it('does not show a remote state that has no valid user, and cleans the bad fields', async () => {
    const w = world()
    const a = w.room(ann)
    const raw = w.connect()
    const joined = raw.join('board:1')
    await settle(w.clock)
    await joined
    raw.send({ type: 'awareness', room: 'board:1', state: { user: { id: 7 } } })
    await settle(w.clock)
    expect(a.presence.state.peers).toEqual([])
    raw.send({
      type: 'awareness',
      room: 'board:1',
      state: { user: { ...bob }, status: 'gone', typing: 'yes', pointer: { x: 'a', y: 1 } },
    })
    await settle(w.clock)
    expect(a.presence.state.peers).toEqual([
      expect.objectContaining({ user: bob, status: 'online', typing: false, pointer: null }),
    ])
  })

  it('replaces a color that is not a hex color, drops an avatar that is not https, and keeps no prototype key', () => {
    const hostile = JSON.parse(
      '{"user":{"id":"u9","name":"Eve","color":"red;background:url(x)","avatarUrl":"javascript:alert(1)"},' +
        '"__proto__":{"polluted":true},"constructor":{"x":1},"prototype":1,"mood":"ok"}',
    ) as JsonObject
    const presence = readPresence(hostile)
    expect(presence?.user).toEqual({ id: 'u9', name: 'Eve', color: '#6b7280' })
    expect(Object.keys(presence?.extra ?? {})).toEqual(['mood'])
    expect(Object.getPrototypeOf(presence?.extra)).toBe(Object.prototype)
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    const http = readPresence({ user: { ...bob, avatarUrl: 'http://example.com/b.png' } })
    expect(http?.user).toEqual({ id: 'u2', name: 'Bob', color: '#0000ff' })
    expect(readPresence({ user: { ...bob } })?.user).toEqual(bob)
  })

  it('reads a pointer only when it has two finite numbers', () => {
    const read = (pointer: unknown) => readPresence({ user: { ...bob }, pointer } as never)?.pointer
    expect(read({ x: 1, y: 2, z: 3 })).toEqual({ x: 1, y: 2 })
    for (const pointer of [undefined, null, 'x', [1, 2], { x: 1 }, { y: 1 }, { x: 1, y: '2' }])
      expect(read(pointer)).toBeNull()
  })

  it('accepts the same hex colors as the components, and no other value', () => {
    for (const color of ['#abc', '#abcd', '#a0b1c2', '#A0B1C2d3']) {
      expect(isHexColor(color)).toBe(true)
      expect(readPresence({ user: { ...bob, color } })?.user.color).toBe(color)
    }
    for (const color of ['red', '#ab', '#abcde', '#a0b1c2d', 'url(x)', '#a0b1c2;x', 7]) {
      expect(isHexColor(color)).toBe(false)
    }
    expect(readPresence({ user: { ...bob, color: '#ab' } })?.user.color).toBe('#6b7280')
  })

  it('sends the null awareness state before it leaves the room', async () => {
    const w = world()
    const a = w.room(ann)
    await settle(w.clock)
    a.presence.destroy()
    await settle(w.clock)
    const tail = w.sent.filter(m => m.type === 'leave' || m.type === 'awareness').slice(-2)
    expect(tail.map(m => (m.type === 'awareness' ? `awareness ${m.state}` : m.type))).toEqual([
      'awareness null',
      'leave',
    ])
    expect(a.connection.error).toBeUndefined()
  })

  it('shows the peers of a room that another holder joined before', async () => {
    const w = world()
    const connection = w.connect()
    connection.retain('board:1')
    await settle(w.clock)
    const a = new PresenceRoom({ connection, room: 'board:1', user: ann, clock: w.clock })
    const b = w.room(bob)
    await settle(w.clock)
    expect(a.state.peers.map(p => p.user)).toEqual([bob])
    expect(b.presence.state.peers.map(p => p.user)).toEqual([ann])
  })

  it('removes a peer that leaves', async () => {
    const w = world()
    const a = w.room(ann)
    const b = w.room(bob)
    await settle(w.clock)
    b.presence.destroy()
    await settle(w.clock)
    expect(a.presence.state.peers).toEqual([])
  })

  it('works on the awareness of a document, and keeps its other fields', async () => {
    const w = world()
    const awareness = new JsonAwareness('local')
    awareness.setLocalStateField('loroCursor', [1, 2])
    const presence = new PresenceRoom({ awareness, user: ann, clock: w.clock })
    presence.setPointer({ x: 5, y: 6 })
    await settle(w.clock, 1000)
    expect(awareness.getLocalState()).toEqual({
      loroCursor: [1, 2],
      user: ann,
      status: 'online',
      typing: false,
      pointer: { x: 5, y: 6 },
    })
    awareness.applyRemoteState('s9', { user: { ...bob } })
    expect(presence.state.peers.map(p => p.clientId)).toEqual(['s9'])
    presence.destroy()
    // The editor carets of the doc session use `user`, so it stays.
    expect(awareness.getLocalState()).toEqual({ loroCursor: [1, 2], user: ann })
  })
})
