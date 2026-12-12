import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { Server } from 'socket.io'
import { io as connect } from 'socket.io-client'
import type { Socket } from 'socket.io-client'
import { createDovetailServer } from '../src/index.ts'
import type { DovetailServer } from '../src/index.ts'
import { attachSocketIo, minBufferSize } from '../src/socketio.ts'
import type { SocketIoNamespace, SocketIoServerSocket } from '../src/socketio.ts'

const stops: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop()
})

/** A Socket.IO server on a free port, with the buffer that Dovetail needs. */
async function start(server: DovetailServer = createDovetailServer(), namespace?: string) {
  const http = createServer()
  const io = new Server(http, { maxHttpBufferSize: minBufferSize(server) })
  const detach = attachSocketIo(server, io, namespace ? { namespace } : {})
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  const port = (http.address() as AddressInfo).port
  stops.push(() => new Promise<void>(resolve => io.close(() => resolve())))
  return { io, server, detach, url: `http://127.0.0.1:${port}` }
}

/** A raw client socket that keeps each frame and each close event in a queue. */
async function client(url: string, transports: ('websocket' | 'polling')[] = ['websocket']) {
  const socket: Socket = connect(url, { transports, reconnection: false, forceNew: true })
  const events: unknown[][] = []
  let wake: (() => void) | undefined
  const push = (event: unknown[]) => {
    events.push(event)
    wake?.()
  }
  socket.on('dovetail', (frame: unknown) => push(['frame', JSON.parse(String(frame))]))
  socket.on('dovetail:close', (info: unknown) => push(['close', info]))
  socket.on('disconnect', (reason: string) => push(['disconnect', reason]))
  await new Promise<void>((resolve, reject) => {
    socket.on('connect', () => resolve())
    socket.on('connect_error', reject)
  })
  stops.push(() => void socket.disconnect())
  return {
    socket,
    send: (frame: unknown) => socket.emit('dovetail', frame),
    async next(): Promise<unknown[]> {
      while (events.length === 0) await new Promise<void>(resolve => (wake = resolve))
      return events.shift() as unknown[]
    },
  }
}

const hello = JSON.stringify({ type: 'hello', versions: [1] })

describe('attachSocketIo', () => {
  for (const transports of [['websocket'], ['polling']] as const) {
    it(`moves each frame as the event \`dovetail\` over ${transports[0]}`, async () => {
      const { url } = await start()
      const c = await client(`${url}/dovetail`, [...transports])
      c.send(hello)
      expect(await c.next()).toEqual(['frame', expect.objectContaining({ type: 'welcome' })])
      c.send(JSON.stringify({ type: 'ping', id: 'p1' }))
      expect(await c.next()).toEqual(['frame', { type: 'pong', ref: 'p1' }])
    })
  }

  it('answers an argument that is not a string with `invalid-message`', async () => {
    const { url } = await start()
    const c = await client(`${url}/dovetail`)
    c.send({ type: 'hello', versions: [1] })
    expect(await c.next()).toEqual([
      'frame',
      expect.objectContaining({ type: 'error', code: 'invalid-message' }),
    ])
  })

  it('sends `dovetail:close` with the code, after the frames before it, then disconnects', async () => {
    const server = createDovetailServer({ authenticate: () => null })
    const { url } = await start(server)
    const c = await client(`${url}/dovetail`)
    c.send(JSON.stringify({ type: 'hello', versions: [1], token: 'bad' }))
    expect(await c.next()).toEqual([
      'frame',
      expect.objectContaining({ type: 'error', code: 'unauthorized' }),
    ])
    expect(await c.next()).toEqual(['close', { code: 1008, reason: 'unauthorized' }])
    expect(await c.next()).toEqual(['disconnect', 'io server disconnect'])
  })

  it('serves the namespace of the options', async () => {
    const { url } = await start(createDovetailServer(), '/sync')
    const c = await client(`${url}/sync`)
    c.send(hello)
    expect(await c.next()).toEqual(['frame', expect.objectContaining({ type: 'welcome' })])
  })

  it('ends the session when the client disconnects', async () => {
    const { url, server } = await start()
    const c = await client(`${url}/dovetail`)
    c.send(hello)
    await c.next()
    expect(server.connections).toBe(1)
    c.socket.disconnect()
    await expect.poll(() => server.connections).toBe(0)
  })

  it('stops: it takes no new socket, and closes the open sockets with 1001', async () => {
    const { url, server, detach } = await start()
    const c = await client(`${url}/dovetail`)
    c.send(hello)
    await c.next()
    detach()
    expect(await c.next()).toEqual(['close', { code: 1001, reason: 'going away' }])
    await expect.poll(() => server.connections).toBe(0)
    const late = await client(`${url}/dovetail`)
    late.send(hello)
    const answer = await Promise.race([
      late.next(),
      new Promise(resolve => setTimeout(() => resolve('no answer'), 200)),
    ])
    expect(answer).toBe('no answer')
  })

  it('refuses a Socket.IO server whose buffer cannot hold the largest frame', () => {
    const server = createDovetailServer()
    const io = new Server(createServer())
    expect(() => attachSocketIo(server, io)).toThrow(
      `attachSocketIo: set maxHttpBufferSize to ${minBufferSize(server)} or more`,
    )
    expect(minBufferSize(server)).toBe(2 * 1024 * 1024 + 4096)
    const small = createDovetailServer({ limits: { maxMessageBytes: 1000 } })
    expect(minBufferSize(small)).toBe(6096)
    expect(() => attachSocketIo(small, io)).not.toThrow()
  })

  it('refuses a Socket.IO server with no HTTP server yet', () => {
    expect(() => attachSocketIo(createDovetailServer(), new Server())).toThrow(
      /attach the Socket.IO server to an HTTP server first/,
    )
  })

  it('closes with 1013 when the packets of Engine.IO and its WebSocket wait too long', async () => {
    const server = createDovetailServer({ limits: { maxBufferedBytes: 100 } })
    let connection: ((socket: SocketIoServerSocket) => void) | undefined
    const namespace: SocketIoNamespace = {
      on: (_event, listener) => void (connection = listener),
      off: () => undefined,
    }
    attachSocketIo(server, {
      engine: { opts: { maxHttpBufferSize: minBufferSize(server) } },
      of: () => namespace,
    })
    const emitted: unknown[][] = []
    const handlers = new Map<string, (...args: unknown[]) => void>()
    let disconnected = 0
    connection?.({
      emit: (...args: unknown[]) => void emitted.push(args),
      on: (event, listener) => void handlers.set(event, listener as (...a: unknown[]) => void),
      disconnect: () => void disconnected++,
      // 60 bytes wait in a packet of Engine.IO, and 60 bytes in its WebSocket.
      conn: {
        writeBuffer: [{ data: 'x'.repeat(60) }],
        transport: { socket: { bufferedAmount: 60 } },
      },
    })
    handlers.get('dovetail')?.(hello)
    await expect.poll(() => emitted.map(([event]) => event)).toEqual(['dovetail', 'dovetail:close'])
    expect(emitted[1]).toEqual(['dovetail:close', { code: 1013, reason: 'too slow' }])
    expect(disconnected).toBe(1)
  })
})
