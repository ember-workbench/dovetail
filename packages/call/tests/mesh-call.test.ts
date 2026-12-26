// meshCall on a real Dovetail server: the signals go over the `signal` frame of a Connection,
// and the roster comes from a PresenceRoom. The peer connections are the fake ones.
import { describe, expect, it } from 'vitest'
import { Connection, PresenceRoom } from '@dovetail-ts/core'
import type { PresenceUser } from '@dovetail-ts/core'
import { createDovetailServer } from '../../server/src/server.ts'
import type { DovetailServerOptions } from '../../server/src/server.ts'
import { FakeClock, FakeHub, NetworkSwitch } from '../../test-support/src/index.ts'
import {
  CALLS_UNAVAILABLE,
  CallState,
  connectionSignaling,
  meshCall,
  presenceRoster,
} from '../src/index.ts'
import { FakeTrack, fakeFactory } from './fake-rtc.ts'
import { settle } from './helpers.ts'

function world(options: DovetailServerOptions = {}, channelPresence = false) {
  const clock = new FakeClock()
  const network = new NetworkSwitch()
  const hub = new FakeHub({ clock, network })
  const server = createDovetailServer({
    clock,
    authenticate: token => ({ id: token ?? 'anonymous' }),
    onWarning: () => {},
    signals: true,
    ...options,
  })
  const frames: string[] = []
  hub.onConnection(peer => {
    peer.onMessage(message => frames.push(message.type))
    server.accept(peer)
  })
  const rtc = fakeFactory()
  const person = (name: string, peer: string) => {
    const user: PresenceUser = { id: name, name, color: '#123456' }
    const connection = new Connection({
      transport: () => hub.connect(),
      clock,
      network,
      getToken: () => name,
      heartbeatInterval: 0,
    })
    connection.connect()
    const presence = new PresenceRoom({ connection, room: 'meet:1', user, clock })
    const call = meshCall({
      connection,
      presence,
      room: 'meet:1',
      peer,
      channelPresence,
      createPeerConnection: rtc.create,
      createStream: () => ({ id: `stream-${peer}-${Math.random()}` }),
      clock,
    })
    return { connection, presence, call }
  }
  return { clock, network, rtc, person, frames, server }
}

describe('meshCall', () => {
  it('connects two people through the signal frame of the server', async () => {
    const w = world({ iceServers: () => [{ urls: 'turn:turn.example.com', credential: 'c' }] })
    const ann = w.person('ann', 'peer-ann')
    const bob = w.person('bob', 'peer-bob')
    ann.call.publish('video', new FakeTrack('video'))
    bob.call.publish('audio', new FakeTrack('audio'))
    ann.call.join()
    bob.call.join()
    await settle(w.clock)
    expect(ann.call.state).toBe(CallState.Connected)
    expect(bob.call.state).toBe(CallState.Connected)
    expect(ann.call.remoteTracks.map(t => [t.peer, t.kind])).toEqual([['peer-bob', 'audio']])
    expect(bob.call.remoteTracks.map(t => [t.peer, t.kind])).toEqual([['peer-ann', 'video']])
    expect(w.frames).toContain('signal')
    // The ICE servers of the welcome go to each peer connection.
    expect(w.rtc.made.map(pc => pc.config.iceServers)).toEqual([
      [{ urls: 'turn:turn.example.com', credential: 'c' }],
      [{ urls: 'turn:turn.example.com', credential: 'c' }],
    ])
  })

  it('removes the call fields from the presence at leave', async () => {
    const w = world()
    const ann = w.person('ann', 'peer-ann')
    const bob = w.person('bob', 'peer-bob')
    ann.call.join()
    bob.call.join()
    await settle(w.clock)
    expect(bob.presence.state.peers[0]?.extra).toEqual({
      call: { id: 'meet:1', peer: 'peer-ann' },
    })
    ann.call.leave()
    await settle(w.clock)
    expect(bob.presence.state.peers[0]?.extra).toEqual({})
    expect(ann.call.state).toBe(CallState.Left)
  })

  it('reports that calls are not available on a server of version 1', async () => {
    const w = world({ signals: false })
    const ann = w.person('ann', 'peer-ann')
    await settle(w.clock)
    ann.call.join()
    await settle(w.clock)
    expect(ann.call.state).toBe(CallState.Left)
    expect(ann.call.error).toBe(CALLS_UNAVAILABLE)
  })

  it('removes the call fields from the presence on a server of version 1', async () => {
    const w = world({ signals: false })
    const ann = w.person('ann', 'peer-ann')
    const bob = w.person('bob', 'peer-bob')
    await settle(w.clock)
    ann.call.join()
    await settle(w.clock)
    expect(ann.call.state).toBe(CallState.Left)
    expect(bob.presence.state.peers[0]?.extra).toEqual({})
  })

  it('connects when one person makes the call and joins it later', async () => {
    const w = world()
    const bob = w.person('bob', 'peer-bob')
    const ann = w.person('ann', 'peer-ann')
    bob.call.join()
    await settle(w.clock)
    ann.call.join()
    await settle(w.clock)
    expect(ann.call.peers.map(p => p.state)).toEqual(['connected'])
    expect(bob.call.peers.map(p => p.state)).toEqual(['connected'])
  })

  it('goes to reconnecting when the connection drops, and back when it opens again', async () => {
    const w = world()
    const ann = w.person('ann', 'peer-ann')
    const bob = w.person('bob', 'peer-bob')
    ann.call.join()
    bob.call.join()
    await settle(w.clock)
    expect(ann.call.state).toBe(CallState.Connected)
    w.network.set('offline')
    await settle(w.clock)
    expect(ann.call.state).toBe(CallState.Reconnecting)
    w.network.set('online')
    // Steps of one second, so the reconnect runs before the grace time of the links ends.
    for (let i = 0; i < 5; i++) await settle(w.clock, 1000)
    expect(ann.call.state).toBe(CallState.Connected)
    // The media did not use the connection: the peer connections are the first two.
    expect(w.rtc.made).toHaveLength(2)
  })
})

describe('connectionSignaling', () => {
  it('sends a rate-limited signal again once, after retryAfter', async () => {
    const w = world({ limits: { maxSignalsPerSecond: 1, signalBurst: 1 } })
    const ann = w.person('ann', 'peer-ann')
    const bob = w.person('bob', 'peer-bob')
    await settle(w.clock)
    const signaling = connectionSignaling(ann.connection, 'meet:1', {
      clock: w.clock,
      retryAfter: 2000,
    })
    const got: unknown[] = []
    connectionSignaling(bob.connection, 'meet:1').subscribe((_from, data) => got.push(data))
    expect(signaling.ready).toBe(true)
    signaling.send(bob.connection.session ?? '', { n: 1 })
    signaling.send(bob.connection.session ?? '', { n: 2 })
    await settle(w.clock)
    expect(got).toEqual([{ n: 1 }])
    await settle(w.clock, 2000)
    expect(got).toEqual([{ n: 1 }, { n: 2 }])
    signaling.destroy()
  })
})

describe('presenceRoster', () => {
  it('lists the peers of the same call only, by peer id, with their session', async () => {
    const w = world()
    const ann = w.person('ann', 'peer-ann')
    const bob = w.person('bob', 'peer-bob')
    const cid = w.person('cid', 'peer-cid')
    await settle(w.clock)
    const roster = presenceRoster(ann.presence, { call: 'meet:1', peer: 'peer-ann' })
    bob.presence.set({ call: { id: 'meet:1', peer: 'peer-bob' } })
    cid.presence.set({ call: { id: 'meet:2', peer: 'peer-cid' } })
    await settle(w.clock)
    expect(roster.entries).toEqual([{ peer: 'peer-bob', session: bob.connection.session }])
    roster.destroy()
    await settle(w.clock)
    expect(bob.presence.state.peers.find(p => p.user.id === 'ann')?.extra).toEqual({})
  })
})

/** Runs the tasks of the fake channels, but no timer of the FakeClock: the server relays wait. */
async function channelsOnly(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve))
}

describe('meshCall with channelPresence (WI-C4)', () => {
  it('is off by default: nothing goes on the data channels', async () => {
    const w = world()
    const ann = w.person('ann', 'peer-ann')
    const bob = w.person('bob', 'peer-bob')
    ann.call.join()
    bob.call.join()
    await settle(w.clock)
    ann.presence.set({ note: 'one' })
    await settle(w.clock)
    expect(bob.presence.state.peers[0]?.extra['note']).toBe('one')
    expect(ann.call.channelPresence).toBeUndefined()
    expect(w.rtc.made.flatMap(pc => pc.dataChannels.flatMap(c => c.sent))).toEqual([])
  })

  it('carries presence on the channel before the server relay, with the user id of the server', async () => {
    const w = world({}, true)
    const ann = w.person('ann', 'peer-ann')
    const bob = w.person('bob', 'peer-bob')
    ann.call.join()
    bob.call.join()
    await settle(w.clock)
    const frames = w.frames.filter(type => type === 'awareness').length
    ann.presence.set({ note: 'fast' })
    await channelsOnly()
    // The server relay waits for the clock, so the channel carried the state.
    expect(bob.presence.state.peers[0]?.extra['note']).toBe('fast')
    expect(bob.presence.state.peers[0]?.user.id).toBe('ann')
    expect(bob.call.channelPresence?.applied).toBeGreaterThan(0)
    await settle(w.clock)
    // Each state also went to the server, which stays the authority.
    expect(w.frames.filter(type => type === 'awareness').length).toBeGreaterThan(frames)
    expect(bob.presence.state.peers[0]?.extra['note']).toBe('fast')
  })

  it('falls back to the server path when the channel closes (FR-C3)', async () => {
    const w = world({}, true)
    const ann = w.person('ann', 'peer-ann')
    const bob = w.person('bob', 'peer-bob')
    ann.call.join()
    bob.call.join()
    await settle(w.clock)
    w.rtc.made[0]?.dataChannels[0]?.close()
    const applied = bob.call.channelPresence?.applied
    ann.presence.set({ note: 'after the close' })
    await channelsOnly()
    expect(bob.presence.state.peers[0]?.extra['note']).toBeUndefined()
    await settle(w.clock)
    expect(bob.presence.state.peers[0]?.extra['note']).toBe('after the close')
    expect(bob.call.channelPresence?.applied).toBe(applied)
    expect(ann.call.state).toBe(CallState.Connected)
  })

  it('stops the channel presence at leave', async () => {
    const w = world({}, true)
    const ann = w.person('ann', 'peer-ann')
    const bob = w.person('bob', 'peer-bob')
    ann.call.join()
    bob.call.join()
    await settle(w.clock)
    const sent = ann.call.channelPresence?.sent
    ann.call.leave()
    ann.presence.set({ note: 'gone' })
    await settle(w.clock)
    expect(ann.call.channelPresence?.sent).toBe(sent)
  })
})
