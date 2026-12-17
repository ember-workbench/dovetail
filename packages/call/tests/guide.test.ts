// The samples of the guide page "Calls" (docs-app/app/templates/features/calls.md). Each
// region (`// #region <name>` to `// #endregion`) is a code block of the page, and each
// TypeScript block of the page is a region, so the code of the page typechecks and runs. The
// check is the one of `docs-app/tests/unit/samples-test.ts`: the tokens with no white space.
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Connection, PresenceRoom } from '@dovetail-ts/core'
import type { PresenceUser } from '@dovetail-ts/core'
import { createDovetailServer, turnCredentials } from '../../server/src/index.ts'
import type { DovetailServer } from '../../server/src/index.ts'
import { FakeHub, NetworkSwitch } from '../../test-support/src/index.ts'
import { CALLS_UNAVAILABLE, CallState, meshCall } from '../src/index.ts'
import type { Call } from '../src/index.ts'
import { FakeTrack, fakeFactory } from './fake-rtc.ts'

const PAGE = new URL('../../../docs-app/app/templates/features/calls.md', import.meta.url)
const SOURCE = readFileSync(new URL(import.meta.url), 'utf8')

function regions(source: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const match of source.matchAll(/\/\/ #region (\S+)\n([\s\S]*?)\n\s*\/\/ #endregion/g)) {
    found.set(match[1]!, match[2]!)
  }
  return found
}

function tsBlocks(source: string): string[] {
  return [...source.matchAll(/```ts\n([\s\S]*?)\n```/g)].map(match => match[1]!)
}

function tokens(code: string): string {
  return code.replace(/\s+/g, '').replace(/,([)\]}])/g, '$1')
}

// The browser parts of a call, in Node: the fake peer connections and fake media.
const rtc = fakeFactory()
function browser() {
  vi.stubGlobal('RTCPeerConnection', function (config: RTCConfiguration) {
    return rtc.create({ iceServers: config.iceServers ?? [] })
  })
  vi.stubGlobal('MediaStream', function () {
    return { id: `stream-${crypto.randomUUID()}` }
  })
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async () => ({
        getTracks: () => [new FakeTrack('audio'), new FakeTrack('video')],
      }),
      getDisplayMedia: async () => ({ getVideoTracks: () => [new FakeTrack('video')] }),
    },
  })
}

const servers: DovetailServer[] = []
afterEach(() => {
  vi.unstubAllGlobals()
  for (const server of servers.splice(0)) server.close()
})

const authenticate = (token: string | undefined) => (token ? { id: token } : null)
const turnSecret = 'the shared secret of the TURN server'
const rendered: string[] = []
const render = (state: string, tracks: Call['remoteTracks']) =>
  rendered.push(`${state}:${tracks.length}`)
const messages: string[] = []
const showMessage = (text: string) => messages.push(text)

function server(signals = true) {
  if (!signals) return createDovetailServer({ authenticate })
  // #region server
  const server = createDovetailServer({
    authenticate,
    signals: (user, room) => user !== null && room.startsWith('meet:'),
    iceServers: async user => [
      await turnCredentials({
        secret: turnSecret,
        urls: ['turn:turn.example.com:3478', 'turns:turn.example.com:5349'],
        user: user?.id,
      }),
    ],
  })
  // #endregion
  return server
}

function world(signals = true) {
  browser()
  const s = server(signals)
  servers.push(s)
  const hub = new FakeHub()
  hub.onConnection(peer => s.accept(peer))
  const network = new NetworkSwitch()
  return (name: string) => {
    const connection = new Connection({
      transport: () => hub.connect(),
      network,
      getToken: () => name,
      heartbeatInterval: 0,
    })
    connection.connect()
    const user: PresenceUser = { id: name, name, color: '#1d4ed8' }
    return { connection, user }
  }
}

async function start(connection: Connection, user: PresenceUser): Promise<Call> {
  // #region call
  const presence = new PresenceRoom({ connection, room: 'meet:42', user })
  const call = meshCall({ connection, presence, room: 'meet:42' })

  const media = await navigator.mediaDevices.getUserMedia({ audio: true, video: true })
  for (const track of media.getTracks())
    call.publish(track.kind === 'audio' ? 'audio' : 'video', track)

  call.subscribe(() => render(call.state.value, call.remoteTracks))
  call.join()
  // #endregion
  return call
}

describe('the guide page "Calls"', () => {
  it('has each sample of this file as a code block, and each TypeScript block is a sample', () => {
    const page = readFileSync(PAGE, 'utf8')
    const samples = [...regions(SOURCE).values()].map(tokens)
    const blocks = tsBlocks(page).map(tokens)
    expect(samples.length).toBeGreaterThan(0)
    expect(samples.filter(sample => !blocks.includes(sample))).toEqual([])
    expect(blocks.filter(block => !samples.includes(block))).toEqual([])
  })

  it('runs the server and the call samples: two people connect, with TURN credentials', async () => {
    const person = world()
    const ann = person('ann')
    const bob = person('bob')
    const calls = [await start(ann.connection, ann.user), await start(bob.connection, bob.user)]
    await vi.waitFor(() => {
      for (const call of calls) expect(call.state).toBe(CallState.Connected)
    })
    expect(calls[0]?.remoteTracks.map(t => t.kind).sort()).toEqual(['audio', 'video'])
    expect(rendered).toContain('connected:2')
    const [server] = rtc.made.at(-1)?.config.iceServers ?? []
    expect(server).toMatchObject({
      urls: ['turn:turn.example.com:3478', 'turns:turn.example.com:5349'],
    })
    expect(server?.username).toMatch(/^\d+:(ann|bob)$/)
  })

  it('runs the control samples', async () => {
    const person = world()
    const ann = person('ann')
    const call = await start(ann.connection, ann.user)
    // #region controls
    call.mute('audio', true)

    const screen = await navigator.mediaDevices.getDisplayMedia({ video: true })
    const [shared] = screen.getVideoTracks()
    if (shared) call.publish('screen', shared)

    call.leave()
    // #endregion
    expect(call.muted('audio')).toBe(true)
    expect(call.local('screen')).toBeDefined()
    expect(call.state).toBe(CallState.Left)
  })

  it('runs the full sample: a fifth person makes the call full', async () => {
    const person = world()
    const calls: Call[] = []
    for (const name of ['ann', 'bob', 'cy', 'dee']) {
      const p = person(name)
      calls.push(await start(p.connection, p.user))
    }
    await vi.waitFor(() => {
      for (const c of calls) expect(c.state).toBe(CallState.Connected)
    })
    const call = calls[0]!
    // #region full
    call.subscribe(() => {
      if (call.full) showMessage('This call has 4 people. Start a new room for more people.')
    })
    // #endregion
    const eve = person('eve')
    await start(eve.connection, eve.user)
    await vi.waitFor(() =>
      expect(messages).toContain('This call has 4 people. Start a new room for more people.'),
    )
    expect(call.peers).toHaveLength(3)
  })

  it('runs the channel presence sample', async () => {
    const person = world()
    const ann = person('ann')
    const { connection, user } = ann
    // #region channel-presence
    const presence = new PresenceRoom({ connection, room: 'meet:42', user })
    const call = meshCall({ connection, presence, room: 'meet:42', channelPresence: true })
    // #endregion
    expect(call.channelPresence).toBeDefined()
    call.leave()
  })

  it('runs the unavailable sample on a server with no signals', async () => {
    const person = world(false)
    const ann = person('ann')
    const call = await start(ann.connection, ann.user)
    await vi.waitFor(() => expect(call.state).toBe(CallState.Left))
    // #region unavailable
    if (call.state === CallState.Left && call.error === CALLS_UNAVAILABLE)
      showMessage('Calls are not available on this server.')
    // #endregion
    expect(messages).toContain('Calls are not available on this server.')
  })
})
