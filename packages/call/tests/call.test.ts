// The call statechart and the mesh transport, on the fake peer connection and a test signal
// path.
import { readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { FakeClock } from '../../test-support/src/index.ts'
import { Call, CallMachine, CallState, MeshTransport } from '../src/index.ts'
import type { MeshTransportOptions } from '../src/index.ts'
import { FakeStream, FakeTrack, fakeFactory } from './fake-rtc.ts'
import { SignalHub, TestRoster, settle } from './helpers.ts'

describe('CallMachine', () => {
  it('goes lobby, joining, connected, reconnecting, connected, left', () => {
    const m = new CallMachine()
    expect(m.state).toBe(CallState.Lobby)
    m.join()
    expect(m.state).toBe(CallState.Joining)
    m.connected()
    expect(m.state).toBe(CallState.Connected)
    m.lost()
    expect(m.state).toBe(CallState.Reconnecting)
    m.connected()
    expect(m.state).toBe(CallState.Connected)
    m.leave()
    expect(m.state).toBe(CallState.Left)
    expect(m.can.join).toBe(false)
    expect(m.can.connected).toBe(false)
  })

  it('ends in left with the reason when the server cannot carry calls', () => {
    const m = new CallMachine()
    m.join()
    m.unavailable('calls are not available on this server')
    expect(m.state).toBe(CallState.Left)
    expect(m.error).toBe('calls are not available on this server')
  })

  it('cannot lose a connection that it does not have', () => {
    const m = new CallMachine()
    expect(m.can.lost).toBe(false)
    m.join()
    expect(m.can.lost).toBe(false)
  })
})

/** A world of peers on one signal hub, with a roster that the test sets. */
function world(options: Partial<MeshTransportOptions> = {}) {
  const clock = new FakeClock()
  const hub = new SignalHub()
  const rtc = fakeFactory()
  let streams = 0
  const peers = new Map<string, { call: Call; roster: TestRoster; session: string }>()
  const add = (peer: string) => {
    const session = `s-${peer}`
    const signaling = hub.end(session)
    const roster = new TestRoster()
    const transport = new MeshTransport({
      signaling,
      roster,
      call: 'meet:1',
      peer,
      createPeerConnection: rtc.create,
      createStream: () => {
        streams++
        return new FakeStream()
      },
      clock,
      ...options,
    })
    const call = new Call({ transport })
    peers.set(peer, { call, roster, session })
    return call
  }
  /** Sets the roster of each peer to all the other peers. */
  const meet = () => {
    for (const [self, { roster }] of peers)
      roster.set(
        [...peers]
          .filter(([peer]) => peer !== self)
          .map(([peer, { session }]) => ({ peer, session })),
      )
  }
  return { clock, hub, rtc, add, meet, peers, streams: () => streams }
}

describe('a call on the mesh transport', () => {
  it('connects two peers, and each sees the tracks of the other with their kind', async () => {
    const w = world()
    const a = w.add('a')
    const b = w.add('b')
    a.publish('audio', new FakeTrack('audio'))
    a.publish('video', new FakeTrack('video'))
    b.publish('audio', new FakeTrack('audio'))
    w.meet()
    a.join()
    b.join()
    expect(a.state).toBe(CallState.Joining)
    await settle(w.clock)
    expect(a.state).toBe(CallState.Connected)
    expect(b.state).toBe(CallState.Connected)
    expect(b.remoteTracks.map(t => [t.peer, t.kind])).toEqual([
      ['a', 'audio'],
      ['a', 'video'],
    ])
    expect(a.remoteTracks.map(t => [t.peer, t.kind])).toEqual([['b', 'audio']])
    expect(a.peers).toEqual([{ peer: 'b', session: 's-b', state: 'connected' }])
  })

  it('is connected at once when it is alone in the call', async () => {
    const w = world()
    const a = w.add('a')
    a.join()
    await settle(w.clock)
    expect(a.state).toBe(CallState.Connected)
  })

  it('sends only signals with the call id, the peer ids and the session of the target', async () => {
    const w = world()
    w.add('a').join()
    w.add('b').join()
    w.meet()
    await settle(w.clock)
    expect(w.hub.log.length).toBeGreaterThan(0)
    for (const { from, to, data } of w.hub.log) {
      expect(data['call']).toBe('meet:1')
      expect(`s-${String(data['from'])}`).toBe(from)
      expect(`s-${String(data['to'])}`).toBe(to)
    }
  })

  it('ignores a signal of another call or for another peer', async () => {
    const w = world()
    const a = w.add('a')
    a.join()
    const end = w.hub.end('s-x')
    end.send('s-a', { call: 'meet:2', from: 'x', to: 'a', candidate: null })
    end.send('s-a', { call: 'meet:1', from: 'x', to: 'b', candidate: null })
    await settle(w.clock)
    expect(a.peers).toEqual([])
  })

  it('takes a signal of a peer that the roster does not show yet', async () => {
    const w = world()
    const a = w.add('a')
    const b = w.add('b')
    a.join()
    b.join()
    // Only b knows a: a learns of b from its first offer.
    w.peers.get('b')?.roster.set([{ peer: 'a', session: 's-a' }])
    await settle(w.clock)
    expect(a.peers.map(p => p.peer)).toEqual(['b'])
    expect(a.state).toBe(CallState.Connected)
  })

  it('uses no ICE server by default (DEC-7), and the ICE servers of the option', async () => {
    const w = world()
    w.add('a').join()
    w.add('b').join()
    w.meet()
    await settle(w.clock)
    expect(w.rtc.made.map(pc => pc.config)).toEqual([{ iceServers: [] }, { iceServers: [] }])

    const turn = [{ urls: 'turn:turn.example.com', username: 'u', credential: 'c' }]
    const v = world({ iceServers: () => turn })
    v.add('a').join()
    v.add('b').join()
    v.meet()
    await settle(v.clock)
    expect(v.rtc.made.map(pc => pc.config)).toEqual([{ iceServers: turn }, { iceServers: turn }])
  })

  it('goes to reconnecting when the signal path closes or a link fails, and back', async () => {
    const w = world()
    const a = w.add('a')
    w.add('b').join()
    a.join()
    w.meet()
    await settle(w.clock)
    expect(a.state).toBe(CallState.Connected)
    w.hub.ends.get('s-a')?.set({ ready: false })
    expect(a.state).toBe(CallState.Reconnecting)
    w.hub.ends.get('s-a')?.set({ ready: true })
    expect(a.state).toBe(CallState.Connected)

    const pc = w.rtc.made[0]
    pc?.disconnect()
    expect(a.state).toBe(CallState.Reconnecting)
    pc?.fail()
    await settle(w.clock)
    expect(pc?.restarts).toBe(1)
    expect(a.state).toBe(CallState.Connected)
  })

  it('sends an offer again when the signal path was down at the first time', async () => {
    const w = world()
    const a = w.add('a')
    const b = w.add('b')
    a.join()
    b.join()
    w.meet()
    await settle(w.clock)
    const end = w.hub.ends.get('s-b')
    end?.set({ ready: false })
    w.rtc.made.forEach(pc => pc.fail())
    w.hub.log.length = 0
    await settle(w.clock)
    expect(w.rtc.made.map(pc => pc.signalingState)).toContain('have-local-offer')
    end?.set({ ready: true })
    await settle(w.clock)
    expect(w.rtc.made.map(pc => pc.signalingState)).toEqual(['stable', 'stable'])
    expect(b.state).toBe(CallState.Connected)
    // Only the last offer went, and not the descriptions before it.
    const own = w.hub.log.filter(({ from, data }) => from === 's-b' && 'description' in data)
    expect(own).toHaveLength(1)
    // An update of the roster while the path works sends nothing again.
    const log = w.hub.log.length
    w.rtc.made.forEach(pc => pc.disconnect())
    w.meet()
    await settle(w.clock)
    expect(w.hub.log).toHaveLength(log)
  })

  it('takes a signal while its own path is not ready, and never from an empty or its own id', async () => {
    // The candidate comes before a description, so the link of x reports an error.
    const errors: unknown[] = []
    const w = world({ onError: error => errors.push(error) })
    const a = w.add('a')
    w.hub.ends.get('s-a')?.set({ ready: false })
    a.join()
    const end = w.hub.end('s-x')
    for (const from of ['', 'a', 'x'])
      end.send('s-a', { call: 'meet:1', from, to: 'a', candidate: null })
    await settle(w.clock)
    expect(a.peers.map(p => p.peer)).toEqual(['x'])
    expect(errors).toHaveLength(1)
  })

  it('starts the grace time again when a peer leaves a second time', async () => {
    const w = world({ leaveGrace: 5000 })
    const a = w.add('a')
    w.add('b').join()
    a.join()
    w.meet()
    await settle(w.clock)
    const roster = w.peers.get('a')?.roster
    roster?.set([])
    w.meet()
    roster?.set([])
    await settle(w.clock, 5000)
    expect(a.peers).toEqual([])
  })

  it('sends an offer again when its peer comes back with a new session', async () => {
    const w = world()
    w.add('a').join()
    const b = w.add('b')
    const end = w.hub.ends.get('s-a')
    w.hub.ends.delete('s-a')
    // a lost its session, so the first offer of b does not arrive.
    b.join()
    w.peers.get('b')?.roster.set([{ peer: 'a', session: 's-a' }])
    await settle(w.clock)
    expect(b.peers.map(p => p.state)).toEqual(['connecting'])
    if (end) w.hub.ends.set('s-a2', end)
    w.peers.get('b')?.roster.set([{ peer: 'a', session: 's-a2' }])
    await settle(w.clock)
    expect(b.peers.map(p => p.state)).toEqual(['connected'])
  })

  it('sends the candidates again that went when the signal path was down', async () => {
    const w = world()
    w.add('a').join()
    const b = w.add('b')
    b.join()
    const [endA, endB] = ['s-a', 's-b'].map(session => w.hub.ends.get(session))
    // The path drops each candidate, as when it closes after the answer.
    const deliver = w.hub.deliver.bind(w.hub)
    w.hub.deliver = (from, to, data) => 'candidate' in data || deliver(from, to, data)
    w.meet()
    await settle(w.clock)
    expect(b.peers.map(p => p.state)).toEqual(['connecting'])
    w.hub.deliver = deliver
    w.hub.log.length = 0
    for (const ready of [false, true]) {
      endA?.set({ ready })
      endB?.set({ ready })
    }
    await settle(w.clock)
    expect(b.peers.map(p => p.state)).toEqual(['connected'])
    // The descriptions arrived before, so they do not go again.
    expect(w.hub.log.filter(({ data }) => 'description' in data)).toEqual([])
    // A connected link has no lost candidate.
    w.hub.log.length = 0
    for (const ready of [false, true]) endA?.set({ ready })
    expect(w.hub.log).toEqual([])
  })

  it('goes to reconnecting when a server that carries no calls takes over', async () => {
    const w = world()
    const a = w.add('a')
    a.join()
    expect(a.state).toBe(CallState.Connected)
    w.hub.ends.get('s-a')?.set({ ready: false, unavailable: 'no calls' })
    expect(a.state).toBe(CallState.Reconnecting)
  })

  it('keeps the link of a peer that goes from the roster for a short time, as at a reconnect', async () => {
    const w = world({ leaveGrace: 5000 })
    const a = w.add('a')
    w.add('b').join()
    a.join()
    w.meet()
    await settle(w.clock)
    const roster = w.peers.get('a')?.roster
    roster?.set([])
    await settle(w.clock, 1000)
    roster?.set([{ peer: 'b', session: 's-b2' }])
    await settle(w.clock, 10_000)
    expect(a.peers).toEqual([{ peer: 'b', session: 's-b2', state: 'connected' }])
    expect(w.rtc.made).toHaveLength(2)
  })

  it('closes the link of a peer that left, after the grace time', async () => {
    const w = world({ leaveGrace: 5000 })
    const a = w.add('a')
    w.add('b').join()
    a.join()
    w.meet()
    await settle(w.clock)
    w.peers.get('a')?.roster.set([])
    await settle(w.clock, 4999)
    expect(a.peers).toHaveLength(1)
    await settle(w.clock, 1)
    expect(a.peers).toEqual([])
    expect(w.rtc.made[0]?.signalingState).toBe('closed')
  })

  it('takes up to 4 people, and shows full for a fifth, so the app can move the meeting', async () => {
    const w = world()
    const calls = ['a', 'b', 'c', 'd'].map(peer => w.add(peer))
    for (const call of calls) call.join()
    w.meet()
    await settle(w.clock)
    for (const call of calls) {
      expect(call.state).toBe(CallState.Connected)
      expect(call.peers).toHaveLength(3)
      expect(call.full).toBe(false)
    }
    const e = w.add('e')
    e.join()
    w.meet()
    await settle(w.clock)
    expect(calls[0]?.full).toBe(true)
    expect(calls[0]?.peers).toHaveLength(3)
    expect(e.full).toBe(true)
  })

  it('connects a person who waited when another person leaves the full call', async () => {
    const w = world()
    const calls = ['a', 'b', 'c', 'd'].map(peer => w.add(peer))
    for (const call of calls) call.join()
    w.meet()
    await settle(w.clock)
    const e = w.add('e')
    e.join()
    w.meet()
    await settle(w.clock)
    const made = w.rtc.made.length
    calls[0]?.leave()
    w.peers.delete('a')
    w.meet()
    await settle(w.clock)
    for (const call of [...calls.slice(1), e]) {
      expect(call.full).toBe(false)
      expect(call.peers.map(p => p.state)).toEqual(['connected', 'connected', 'connected'])
    }
    // New links: b, c and d to e, and e to d. The links between b, c and d stay.
    expect(w.rtc.made.length - made).toBe(4)
  })

  it('ends in left when the signal path cannot carry calls', async () => {
    const w = world()
    const a = w.add('a')
    w.hub.ends.get('s-a')?.set({ unavailable: 'calls are not available on this server' })
    a.join()
    await settle(w.clock)
    expect(a.state).toBe(CallState.Left)
    expect(a.error).toBe('calls are not available on this server')
  })

  it('mutes, replaces and stops local tracks', async () => {
    const w = world()
    const a = w.add('a')
    const b = w.add('b')
    a.join()
    b.join()
    w.meet()
    const mic = new FakeTrack('audio')
    a.publish('audio', mic)
    a.publish('screen', new FakeTrack('video'))
    await settle(w.clock)
    expect(a.muted('audio')).toBe(false)
    a.mute('audio', true)
    expect(mic.enabled).toBe(false)
    expect(a.muted('audio')).toBe(true)
    const next = new FakeTrack('audio')
    a.replace('audio', next)
    expect(a.local('audio')).toBe(next)
    a.unpublish('screen')
    await settle(w.clock)
    expect(b.remoteTracks.map(t => t.kind)).toEqual(['audio'])
    // One stream for each kind: a replace keeps the stream.
    expect(w.streams()).toBe(2)
  })

  it('leaves: closes each link and stops the transport', async () => {
    const w = world()
    const a = w.add('a')
    w.add('b').join()
    a.join()
    w.meet()
    await settle(w.clock)
    a.leave()
    expect(a.state).toBe(CallState.Left)
    expect(a.transport.state).toBe('left')
    expect(w.rtc.made[0]?.signalingState).toBe('closed')
  })
})

describe('the source', () => {
  it('names no Google host and no default STUN or TURN server (DEC-7)', () => {
    const dir = new URL('../src/', import.meta.url)
    for (const file of readdirSync(dir)) {
      const text = readFileSync(new URL(file, dir), 'utf8')
      expect(text, file).not.toMatch(/google/i)
      expect(text, file).not.toMatch(/(stun|turns?):[a-z0-9]/i)
    }
  })
})
