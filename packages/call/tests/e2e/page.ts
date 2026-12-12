// The page of the end-to-end test: one person in a call, on a real Dovetail server over
// WebSocket, with the media of the fake camera and microphone of Chromium. esbuild bundles it.
import { MeshTransport, meshCall } from '@dovetail-ts/call'
import { Connection, PresenceRoom } from '@dovetail-ts/core'
import type { JsonObject } from '@dovetail-ts/protocol'
import { WebSocketTransport } from '../../../transport-ws/src/index.ts'

/** What the test reads in the page. */
export interface E2EProbe {
  state(): string
  error(): string | undefined
  version(): number | undefined
  /** The kind and the ready state of each remote track. */
  tracks(): [string, string][]
  /** The width of the remote video, 0 until a frame plays. */
  videoWidth(): number
  /** The UTF-8 size of the data of each signal that this page sent. */
  signalSizes(): number[]
  /** Sets the field `note` of the local presence. */
  setNote(note: string): void
  /** The field `note` of the presence of the other person, or null. */
  peerNote(): string | null
  /** The presence states that came on the data channel and that this page applied. */
  channelApplied(): number
  /** Closes the data channel to each other peer. */
  closeChannels(): void
}

declare global {
  interface Window {
    e2e?: E2EProbe
  }
}

async function start(): Promise<void> {
  const params = new URLSearchParams(location.search)
  const url = params.get('ws') ?? ''
  const name = params.get('name') ?? 'anonymous'
  const connection = new Connection({
    transport: () => new WebSocketTransport({ url }),
    getToken: () => name,
  })
  const sizes: number[] = []
  const send = connection.signal.bind(connection)
  connection.signal = (room: string, to: string, data: JsonObject) => {
    sizes.push(new TextEncoder().encode(JSON.stringify(data)).length)
    return send(room, to, data)
  }
  connection.connect()
  const presence = new PresenceRoom({
    connection,
    room: 'meet:e2e',
    user: { id: name, name, color: '#336699' },
  })
  const call = meshCall({
    connection,
    presence,
    room: 'meet:e2e',
    peer: name,
    channelPresence: params.get('presence') === 'channel',
  })
  const media = await navigator.mediaDevices.getUserMedia({ audio: true, video: true })
  for (const track of media.getTracks())
    call.publish(track.kind === 'audio' ? 'audio' : 'video', track)
  const video = document.createElement('video')
  video.muted = true
  video.autoplay = true
  document.body.append(video)
  call.subscribe(() => {
    const remote = call.remoteTracks.find(t => t.kind === 'video')
    if (remote && video.srcObject === null) {
      const stream = new MediaStream()
      for (const t of call.remoteTracks)
        if (t.track instanceof MediaStreamTrack) stream.addTrack(t.track)
      video.srcObject = stream
    }
  })
  call.join()
  window.e2e = {
    state: () => call.state.value,
    error: () => call.error,
    version: () => connection.version,
    tracks: () =>
      call.remoteTracks.map(t => [
        t.kind,
        t.track instanceof MediaStreamTrack ? t.track.readyState : 'unknown',
      ]),
    videoWidth: () => video.videoWidth,
    signalSizes: () => [...sizes],
    setNote: note => presence.set({ note }),
    peerNote: () => {
      const note = presence.state.peers[0]?.extra['note']
      return typeof note === 'string' ? note : null
    },
    channelApplied: () => call.channelPresence?.applied ?? 0,
    closeChannels: () => {
      const transport = call.transport
      if (!(transport instanceof MeshTransport)) return
      for (const { peer } of transport.peers) transport.link(peer)?.channel.close()
    },
  }
}

void start()
