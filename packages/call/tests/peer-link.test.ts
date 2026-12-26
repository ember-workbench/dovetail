// PeerLink: perfect negotiation on the fake peer connection, with glare, tracks and ICE restart.
import { describe, expect, it } from 'vitest'
import type { JsonObject } from '@dovetail-ts/protocol'
import { PeerLink, readLinkMessage } from '../src/index.ts'
import { FakePeerConnection, FakeStream, FakeTrack } from './fake-rtc.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await new Promise<void>(resolve => setImmediate(resolve))
}

/** Two links that send their messages to each other, in later tasks. */
function pair(a = 'peer-a', b = 'peer-b') {
  const pcs = [
    new FakePeerConnection({ iceServers: [] }),
    new FakePeerConnection({ iceServers: [] }),
  ]
  const sent: { from: string; message: JsonObject }[] = []
  const links: PeerLink[] = []
  const make = (self: string, remote: string, index: number) =>
    new PeerLink({
      self,
      remote,
      connection: pcs[index],
      send: message => {
        sent.push({ from: self, message })
        setImmediate(() => void links[1 - index]?.receive(message))
      },
      onChange: () => {},
    })
  links.push(make(a, b, 0), make(b, a, 1))
  return { links, pcs, sent, a: links[0], b: links[1] }
}

describe('PeerLink', () => {
  it('makes the peer with the lower peer id polite', () => {
    const { a, b } = pair('peer-a', 'peer-b')
    expect(a.polite).toBe(true)
    expect(b.polite).toBe(false)
  })

  it('opens a negotiated data channel, so both sides negotiate with no track', async () => {
    const { a, b, pcs } = pair()
    expect(pcs.map(pc => pc.channels)).toEqual([['dovetail'], ['dovetail']])
    await flush()
    expect(a.state).toBe('connected')
    expect(b.state).toBe('connected')
  })

  it('makes the first offer only on the impolite side, so the first negotiation has no glare', async () => {
    // Chrome cannot answer after it rolls back a first offer with a data channel ("Failed to
    // start SCTP transport"), so the polite side waits for the first offer of the other side.
    const { a, b, pcs } = pair()
    await flush()
    expect(pcs[0]?.log).toEqual(['remote offer', 'local answer'])
    expect(pcs[1]?.log).toEqual(['local offer', 'remote answer'])
    expect([a.ignored, b.ignored]).toEqual([0, 0])
    expect([a.state, b.state]).toEqual(['connected', 'connected'])
  })

  it('sends the tracks that the polite side published before the first offer', async () => {
    const { a, b } = pair()
    a.publish('audio', new FakeTrack('audio'), new FakeStream())
    b.publish('video', new FakeTrack('video'), new FakeStream())
    await flush()
    expect(b.remoteTracks.map(t => [t.peer, t.kind])).toEqual([['peer-a', 'audio']])
    expect(a.remoteTracks.map(t => [t.peer, t.kind])).toEqual([['peer-b', 'video']])
    expect([a.state, b.state]).toEqual(['connected', 'connected'])
  })

  it('settles a glare: both sides offer, the polite side rolls back, the impolite side ignores', async () => {
    const { a, b, pcs } = pair()
    await flush()
    // Both sides publish at once, so both sides send an offer.
    a.publish('audio', new FakeTrack('audio'), new FakeStream())
    b.publish('audio', new FakeTrack('audio'), new FakeStream())
    await flush()
    expect(pcs[0]?.log).toContain('rollback')
    expect(pcs[1]?.log).not.toContain('rollback')
    expect(b.ignored).toBe(1)
    expect(a.ignored).toBe(0)
    expect(pcs.map(pc => pc.signalingState)).toEqual(['stable', 'stable'])
    expect([a.state, b.state]).toEqual(['connected', 'connected'])
    expect(a.remoteTracks.map(t => t.kind)).toEqual(['audio'])
    expect(b.remoteTracks.map(t => t.kind)).toEqual(['audio'])
  })

  it('settles a glare in the other order of delivery too', async () => {
    const { a, b, pcs } = pair('peer-z', 'peer-m')
    await flush()
    a.publish('audio', new FakeTrack('audio'), new FakeStream())
    b.publish('audio', new FakeTrack('audio'), new FakeStream())
    await flush()
    expect(a.polite).toBe(false)
    expect(pcs[1]?.log).toContain('rollback')
    expect(a.ignored).toBe(1)
    expect([a.state, b.state]).toEqual(['connected', 'connected'])
  })

  it('sends the tracks with their kind, so the other side can tell a screen from a camera', async () => {
    const { a, b } = pair()
    await flush()
    const mic = new FakeTrack('audio')
    const camera = new FakeTrack('video')
    const screen = new FakeTrack('video')
    a.publish('audio', mic, new FakeStream())
    a.publish('video', camera, new FakeStream())
    a.publish('screen', screen, new FakeStream())
    await flush()
    expect(b.remoteTracks.map(t => [t.peer, t.kind, t.track.kind])).toEqual([
      ['peer-a', 'audio', 'audio'],
      ['peer-a', 'video', 'video'],
      ['peer-a', 'screen', 'video'],
    ])
    expect(a.state).toBe('connected')
  })

  it('removes the remote track of a kind that the other side stops sending', async () => {
    const { a, b } = pair()
    a.publish('video', new FakeTrack('video'), new FakeStream())
    a.publish('screen', new FakeTrack('video'), new FakeStream())
    await flush()
    a.unpublish('screen')
    await flush()
    expect(b.remoteTracks.map(t => t.kind)).toEqual(['video'])
  })

  it('replaces a track with no new negotiation', async () => {
    const { a, pcs } = pair()
    a.publish('video', new FakeTrack('video'), new FakeStream())
    await flush()
    const before = pcs[0]?.log.length
    const next = new FakeTrack('video')
    a.publish('video', next, new FakeStream())
    await flush()
    expect(pcs[0]?.log.length).toBe(before)
    expect([...(pcs[0]?.senders ?? [])].map(s => s.track)).toEqual([next])
  })

  it('restarts ICE when the connection fails, and connects again', async () => {
    const { a, b, pcs } = pair()
    await flush()
    pcs[0]?.fail()
    expect(a.state).toBe('failed')
    expect(a.restarts).toBe(1)
    await flush()
    expect([a.state, b.state]).toEqual(['connected', 'connected'])
  })

  it('gives no kind to a stream with the name of an Object method', async () => {
    const { a, b } = pair()
    a.publish('video', new FakeTrack('video'), { id: 'stream-1' })
    await flush()
    const tracks = [{ stream: 'constructor', sender: 'x', kind: 'video' }]
    await b.receive({
      description: { type: 'offer', sdp: JSON.stringify({ pc: 'x', tracks }) },
      media: { 'stream-1': 'video' },
    })
    expect(b.remoteTracks.map(t => t.kind)).toEqual(['video'])
  })

  it('takes the first of two answers to one offer, with no error', async () => {
    const errors: unknown[] = []
    const sent: JsonObject[] = []
    const link = new PeerLink({
      self: 'peer-b',
      remote: 'peer-a',
      connection: new FakePeerConnection({ iceServers: [] }),
      send: message => sent.push(message),
      onChange: () => {},
      onError: error => errors.push(error),
    })
    await flush()
    const sdp = JSON.stringify({ pc: 'x', tracks: [] })
    await link.receive({ description: { type: 'answer', sdp } })
    await link.receive({ description: { type: 'answer', sdp } })
    expect(errors).toEqual([])
    expect(link.connection.signalingState).toBe('stable')
  })

  it('stops at close, and sends nothing more', async () => {
    const { a, sent } = pair()
    await flush()
    a.close()
    const count = sent.length
    a.publish('audio', new FakeTrack('audio'), new FakeStream())
    await flush()
    expect(a.state).toBe('closed')
    expect(sent.filter(s => s.from === 'peer-a').length).toBe(
      sent.slice(0, count).filter(s => s.from === 'peer-a').length,
    )
  })
})

describe('readLinkMessage', () => {
  it('keeps the valid fields of a message from a peer, and drops the others', () => {
    expect(
      readLinkMessage({
        description: { type: 'offer', sdp: 'v=0' },
        candidate: { candidate: 'c', sdpMid: 3, sdpMLineIndex: 0, usernameFragment: 'u' },
        media: { s1: 'screen', s2: 'hologram', s3: 4 },
      }),
    ).toEqual({
      description: { type: 'offer', sdp: 'v=0' },
      candidate: { candidate: 'c', sdpMid: null, sdpMLineIndex: 0, usernameFragment: 'u' },
      media: { s1: 'screen' },
    })
    expect(readLinkMessage({ description: { type: 'rollback', sdp: '' }, candidate: 'x' })).toEqual(
      {},
    )
    expect(readLinkMessage({ candidate: null })).toEqual({ candidate: null })
  })

  it('drops a media field that is not an object, and a candidate with no text', () => {
    expect(readLinkMessage({ media: ['screen'], candidate: { candidate: 4 } })).toEqual({})
    expect(readLinkMessage({ media: {}, description: { type: 'answer', sdp: 4 } })).toEqual({
      media: {},
    })
    expect(readLinkMessage({ candidate: { candidate: 'c' } })).toEqual({
      candidate: { candidate: 'c', sdpMid: null, sdpMLineIndex: null },
    })
  })
})
