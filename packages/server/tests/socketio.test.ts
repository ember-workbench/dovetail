import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { io } from 'socket.io-client'
import type { Socket } from 'socket.io-client'
import { afterEach, describe, expect, it } from 'vitest'
import { attachSocketIo, createDovetailServer, listen, nodeServer } from '../src/index.ts'
import type { DovetailServer, SessionInfo } from '../src/index.ts'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function start(server: DovetailServer = createDovetailServer(), path?: string) {
  const listening = await listen(server, { port: 0, path })
  cleanups.push(() => listening.close())
  return listening
}

/** A raw Socket.IO client that keeps each `frame` and each `close` event. */
function client(origin: string, path = '/socket.io') {
  const wire: Socket = io(origin, { path, reconnection: false, forceNew: true })
  cleanups.push(() => void wire.disconnect())
  const frames: unknown[] = []
  const waiters: ((frame: unknown) => void)[] = []
  wire.on('frame', (text: string) => {
    const frame: unknown = JSON.parse(text)
    const waiter = waiters.shift()
    if (waiter) waiter(frame)
    else frames.push(frame)
  })
  const closes: unknown[] = []
  wire.on('close', (data: unknown) => closes.push(data))
  return {
    wire,
    closes,
    connected: new Promise<void>((resolve, reject) => {
      wire.on('connect', resolve)
      wire.on('connect_error', reject)
    }),
    disconnected: new Promise<string>(resolve => wire.on('disconnect', resolve)),
    next: () =>
      new Promise<unknown>(resolve => {
        if (frames.length > 0) resolve(frames.shift())
        else waiters.push(resolve)
      }),
  }
}

describe('the Socket.IO endpoint', () => {
  it('speaks the protocol, and answers a frame that is not valid with an error', async () => {
    const { url } = await start()
    const c = client(url)
    await c.connected
    c.wire.emit('frame', JSON.stringify({ type: 'hello', versions: [1] }))
    expect(await c.next()).toMatchObject({ type: 'welcome', version: 1 })
    c.wire.emit('frame', '{"type":"join"}')
    expect(await c.next()).toMatchObject({ type: 'error', code: 'invalid-message' })
  })

  it('answers a frame that is not a string with an error', async () => {
    const { url } = await start()
    const c = client(url)
    await c.connected
    c.wire.emit('frame', { type: 'hello', versions: [1] })
    expect(await c.next()).toMatchObject({ type: 'error', code: 'invalid-message' })
  })

  it('is under the path of the routes', async () => {
    const { url, port } = await start(createDovetailServer(), '/dovetail')
    expect(url).toBe(`http://localhost:${port}/dovetail`)
    const c = client(`http://localhost:${port}`, '/dovetail/socket.io')
    await c.connected
    c.wire.emit('frame', JSON.stringify({ type: 'hello', versions: [1] }))
    expect(await c.next()).toMatchObject({ type: 'welcome', version: 1 })
  })

  it('does not serve the Socket.IO client file', async () => {
    const { url } = await start()
    expect((await fetch(`${url}/socket.io/socket.io.js`)).status).not.toBe(200)
  })

  it('sends a close event with the code, then disconnects', async () => {
    const server = createDovetailServer({ limits: { helloTimeoutMs: 20 } })
    const { url } = await start(server)
    const c = client(url)
    await c.connected
    expect(await c.disconnected).toBe('io server disconnect')
    expect(c.closes).toEqual([{ code: 1008, reason: expect.any(String) }])
  })

  it('counts a connection, and ends its session at the disconnect', async () => {
    const ended: SessionInfo[] = []
    const server = createDovetailServer({ onSessionEnd: info => void ended.push(info) })
    const { url } = await start(server)
    const c = client(url)
    await c.connected
    c.wire.emit('frame', JSON.stringify({ type: 'hello', versions: [1] }))
    await c.next()
    expect(server.connections).toBe(1)
    c.wire.disconnect()
    await expect.poll(() => server.connections).toBe(0)
    expect(ended).toHaveLength(1)
  })

  it('refuses a new connection over maxConnections', async () => {
    const { url } = await start(createDovetailServer({ limits: { maxConnections: 1 } }))
    const first = client(url)
    await first.connected
    const second = client(url)
    await expect(second.connected).rejects.toThrow(/too many connections/)
  })

  it('disconnects a client that sends a frame over maxMessageBytes', async () => {
    const { url } = await start(createDovetailServer({ limits: { maxMessageBytes: 2000 } }))
    const c = client(url)
    await c.connected
    c.wire.emit('frame', 'x'.repeat(4000))
    expect(await c.disconnected).toMatch(/transport (close|error)/)
  })

  it('leaves the WebSocket and SSE endpoints as they are', async () => {
    const { url } = await start()
    const ws = new WebSocket(`${url.replace('http', 'ws')}/ws`)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve)
      ws.addEventListener('error', reject)
    })
    ws.close()
    const stream = await fetch(`${url}/sse`, { headers: { accept: 'text/event-stream' } })
    expect(stream.status).toBe(200)
    await stream.body?.cancel()
  })
})

describe('the socketIo option', () => {
  it('gives no Socket.IO endpoint with false', async () => {
    const listening = await listen(createDovetailServer(), { port: 0, socketIo: false })
    cleanups.push(() => listening.close())
    const c = client(listening.url)
    await expect(c.connected).rejects.toThrow()
  })

  it('takes Socket.IO server options, as cors', async () => {
    const listening = await listen(createDovetailServer(), {
      port: 0,
      socketIo: { cors: { origin: 'https://app.example' } },
    })
    cleanups.push(() => listening.close())
    const response = await fetch(`${listening.url}/socket.io/?EIO=4&transport=polling`, {
      headers: { origin: 'https://app.example' },
    })
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example')
    await response.body?.cancel()
  })
})

describe('nodeServer with Socket.IO', () => {
  it('has the Socket.IO endpoint before it listens', async () => {
    const http = nodeServer(createDovetailServer(), { path: '/api' })
    await new Promise<void>(resolve => http.listen(0, resolve))
    cleanups.push(() => new Promise<void>(done => void http.close(() => done())))
    const { port } = http.address() as AddressInfo
    const c = client(`http://localhost:${port}`, '/api/socket.io')
    await c.connected
    c.wire.disconnect()
  })
})

describe('attachSocketIo', () => {
  it('adds the endpoint to the HTTP server of the host', async () => {
    const http = createServer((_request, response) => response.end('host'))
    const io = attachSocketIo(http, createDovetailServer(), { path: '/live' })
    await new Promise<void>(resolve => http.listen(0, resolve))
    cleanups.push(
      () =>
        new Promise<void>(done => {
          io.disconnectSockets(true)
          io.engine.close()
          http.close(() => done())
        }),
    )
    const { port } = http.address() as AddressInfo
    expect(await (await fetch(`http://localhost:${port}/`)).text()).toBe('host')
    const c = client(`http://localhost:${port}`, '/live')
    await c.connected
    c.wire.emit('frame', JSON.stringify({ type: 'hello', versions: [1] }))
    expect(await c.next()).toMatchObject({ type: 'welcome', version: 1 })
  })
})

describe('the Socket.IO backpressure', () => {
  it('closes a connection with 1013 when its frames wait over maxBufferedBytes', async () => {
    const server = createDovetailServer({ limits: { maxBufferedBytes: 2000 } })
    const { url } = await start(server)
    const c = client(url)
    await c.connected
    c.wire.emit('frame', JSON.stringify({ type: 'hello', versions: [1] }))
    await c.next()
    c.wire.emit('frame', JSON.stringify({ type: 'join', id: 'j', room: 'note:1' }))
    await c.next()
    // Engine.IO sends one batch, then the next frames wait for it: 100 frames in one task wait.
    for (let i = 0; i < 100; i++) {
      server.publish('note:1', { data: { type: 'note', id: `${i}`, attributes: { title: 'T' } } })
    }
    expect(await c.disconnected).toBe('io server disconnect')
    expect(c.closes).toEqual([{ code: 1013, reason: 'too slow' }])
  })

  it('keeps a connection open when its buffer drains', async () => {
    const server = createDovetailServer({ limits: { maxBufferedBytes: 4096 } })
    const { url } = await start(server)
    const c = client(url)
    await c.connected
    c.wire.emit('frame', JSON.stringify({ type: 'hello', versions: [1] }))
    await c.next()
    // 200 answers are over 4096 bytes in sum. Each one goes before the next one, so none waits.
    for (let i = 0; i < 200; i++) {
      c.wire.emit('frame', JSON.stringify({ type: 'ping', id: `p${i}` }))
      expect(await c.next()).toMatchObject({ type: 'pong', ref: `p${i}` })
    }
  })
})
