// ChannelPresence (WI-C4, ADR 0033 option B): the awareness states of a room on the data channel
// of each link, with the user id from the server state of the same session only.
import { describe, expect, it } from 'vitest'
import type { JsonObject } from '@dovetail-ts/protocol'
import { JsonAwareness } from '../../crdt/src/index.ts'
import { FakeClock } from '../../test-support/src/index.ts'
import { ChannelPresence, MeshTransport } from '../src/index.ts'
import type { ServerAwarenessSource } from '../src/index.ts'
import { fakeFactory } from './fake-rtc.ts'
import { SignalHub, TestRoster, settle } from './helpers.ts'

/** The server path of the test: it gives a state to the awareness, then to the listeners. */
class TestServer implements ServerAwarenessSource {
  readonly #listeners = new Set<(clientId: string, state: JsonObject | null) => void>()

  constructor(readonly awareness: JsonAwareness) {}

  subscribe(listener: (clientId: string, state: JsonObject | null) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** A relay of the server: as `linkAwareness` does it, and then the listeners. */
  relay(clientId: string, state: JsonObject | null): void {
    this.awareness.applyRemoteState(clientId, state)
    for (const listener of [...this.#listeners]) listener(clientId, state)
  }
}

function world(options: { presence?: boolean } = {}) {
  const clock = new FakeClock()
  const hub = new SignalHub()
  const rtc = fakeFactory()
  const people = ['a', 'b'].map(peer => {
    const session = `s-${peer}`
    const awareness = new JsonAwareness(session)
    const server = new TestServer(awareness)
    const roster = new TestRoster()
    const transport = new MeshTransport({
      signaling: hub.end(session),
      roster,
      call: 'meet:1',
      peer,
      createPeerConnection: rtc.create,
      createStream: () => ({ id: `stream-${peer}` }),
      clock,
    })
    const presence =
      options.presence === false ? undefined : new ChannelPresence({ awareness, server, transport })
    return { peer, session, awareness, server, roster, transport, presence }
  })
  const [a, b] = people
  if (!a || !b) throw new Error('two people')
  a.roster.set([{ peer: 'b', session: 's-b' }])
  b.roster.set([{ peer: 'a', session: 's-a' }])
  a.transport.join()
  b.transport.join()
  return { clock, rtc, a, b }
}

const ann = (extra: JsonObject = {}): JsonObject => ({
  user: { id: 'ann', name: 'Ann' },
  ...extra,
})

describe('ChannelPresence', () => {
  it('sends the local state on the channel, and the peer applies it', async () => {
    const w = world()
    await settle(w.clock)
    // The server relayed the first state of a, so b knows the session and its user.
    w.b.server.relay('s-a', ann({ pointer: { x: 1, y: 1 } }))
    w.a.awareness.setLocalState(ann({ pointer: { x: 5, y: 7 } }))
    await settle(w.clock)
    expect(w.b.awareness.getStates().get('s-a')).toEqual(ann({ pointer: { x: 5, y: 7 } }))
    expect(w.a.presence?.sent).toBeGreaterThan(0)
    expect(w.b.presence?.applied).toBe(1)
  })

  it('takes the user id only from the server state of the same session', async () => {
    const w = world()
    await settle(w.clock)
    w.b.server.relay('s-a', ann())
    w.a.awareness.setLocalState({ user: { id: 'boss', name: 'Ann' }, typing: true })
    await settle(w.clock)
    expect(w.b.awareness.getStates().get('s-a')).toEqual({
      user: { id: 'ann', name: 'Ann' },
      typing: true,
    })
  })

  it('removes a user id when the server state of the session has none', async () => {
    const w = world()
    await settle(w.clock)
    w.b.server.relay('s-a', { user: { name: 'Anonymous' } })
    w.a.awareness.setLocalState({ user: { id: 'boss', name: 'Anonymous' } })
    await settle(w.clock)
    expect(w.b.awareness.getStates().get('s-a')).toEqual({ user: { name: 'Anonymous' } })
  })

  it('ignores a state from a session that the server has not shown yet', async () => {
    const w = world()
    await settle(w.clock)
    w.a.awareness.setLocalState(ann({ typing: true }))
    await settle(w.clock)
    expect(w.b.awareness.getStates().has('s-a')).toBe(false)
    expect(w.b.presence?.ignored).toBeGreaterThan(0)
    expect(w.b.presence?.applied).toBe(0)
  })

  it('keeps a newer channel state when an older state comes late from the server', async () => {
    const w = world()
    await settle(w.clock)
    w.b.server.relay('s-a', ann({ n: 0 }))
    w.a.awareness.setLocalState(ann({ n: 1 }))
    await settle(w.clock)
    w.a.awareness.setLocalState(ann({ n: 2 }))
    await settle(w.clock)
    // The server relay of n: 1 comes after the channel gave n: 2.
    w.b.server.relay('s-a', ann({ n: 1 }))
    expect(w.b.awareness.getStates().get('s-a')).toEqual(ann({ n: 2 }))
    // The same state from the server changes nothing.
    w.b.server.relay('s-a', ann({ n: 2 }))
    expect(w.b.awareness.getStates().get('s-a')).toEqual(ann({ n: 2 }))
    // A state that the channel never gave is the newest state: the server is the authority.
    w.b.server.relay('s-a', ann({ n: 9 }))
    expect(w.b.awareness.getStates().get('s-a')).toEqual(ann({ n: 9 }))
    w.b.server.relay('s-a', null)
    expect(w.b.awareness.getStates().has('s-a')).toBe(false)
  })

  it('sends the local state when a channel opens', async () => {
    const w = world()
    w.a.awareness.setLocalState(ann({ early: true }))
    w.b.server.relay('s-a', ann())
    await settle(w.clock)
    expect(w.b.awareness.getStates().get('s-a')).toEqual(ann({ early: true }))
  })

  it('stops using a channel that closed, and the server path stays (FR-C3)', async () => {
    const w = world()
    await settle(w.clock)
    w.b.server.relay('s-a', ann())
    const channel = w.rtc.made[0]?.dataChannels[0]
    channel?.close()
    const sent = w.a.presence?.sent
    w.a.awareness.setLocalState(ann({ after: true }))
    await settle(w.clock)
    expect(w.a.presence?.sent).toBe(sent)
    expect(w.b.awareness.getStates().get('s-a')).toEqual(ann())
    w.b.server.relay('s-a', ann({ after: true }))
    expect(w.b.awareness.getStates().get('s-a')).toEqual(ann({ after: true }))
  })

  it('ignores a message that is not valid', async () => {
    const w = world()
    await settle(w.clock)
    w.b.server.relay('s-a', ann())
    const channel = w.rtc.made[0]?.dataChannels[0]
    const before = w.b.presence?.ignored ?? 0
    for (const text of [
      'not json',
      '[]',
      JSON.stringify({ t: 'other', seq: 1, state: {} }),
      JSON.stringify({ t: 'awareness', seq: 'x', state: {} }),
      JSON.stringify({ t: 'awareness', seq: 1, state: 'x' }),
      JSON.stringify({ t: 'awareness', seq: 1, state: { big: 'x'.repeat(70_000) } }),
    ])
      channel?.send(text)
    await settle(w.clock)
    expect(w.b.awareness.getStates().get('s-a')).toEqual(ann())
    expect((w.b.presence?.ignored ?? 0) - before).toBe(6)
  })

  it('sends nothing on the channel without a ChannelPresence (off by default)', async () => {
    const w = world({ presence: false })
    await settle(w.clock)
    w.a.awareness.setLocalState(ann({ typing: true }))
    await settle(w.clock)
    expect(w.rtc.made.flatMap(pc => pc.dataChannels.flatMap(c => c.sent))).toEqual([])
  })

  it('counts the messages of each channel, for a peer that comes back with the same id', async () => {
    const w = world()
    await settle(w.clock)
    w.b.server.relay('s-a', ann())
    for (const n of [1, 2, 3]) w.a.awareness.setLocalState(ann({ n }))
    await settle(w.clock)
    expect(w.b.awareness.getStates().get('s-a')).toEqual(ann({ n: 3 }))
    // Peer a loads its page again: a new link and a new count, with the same peer id.
    w.b.roster.set([])
    await settle(w.clock, 10_000)
    w.b.roster.set([{ peer: 'a', session: 's-a2' }])
    w.b.server.relay('s-a2', ann())
    const channel = w.rtc.made.at(-1)?.dataChannels[0]
    const other = w.rtc.create({ iceServers: [] }).createDataChannel('dovetail')
    channel?.connect(other)
    other.send(JSON.stringify({ t: 'awareness', seq: 1, state: ann({ n: 4 }) }))
    await settle(w.clock)
    expect(w.b.awareness.getStates().get('s-a2')).toEqual(ann({ n: 4 }))
  })

  it('stops at destroy', async () => {
    const w = world()
    await settle(w.clock)
    w.a.presence?.destroy()
    const before = w.rtc.made[0]?.dataChannels[0]?.sent.length
    w.a.awareness.setLocalState(ann({ typing: true }))
    await settle(w.clock)
    expect(w.rtc.made[0]?.dataChannels[0]?.sent.length).toBe(before)
  })
})
