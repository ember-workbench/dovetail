import { afterEach, describe, expect, it } from 'vitest'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { WebSocket as NodeSocket, WebSocketServer } from 'ws'
import type { Server as HttpServer } from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo } from 'node:net'
import {
  MemoryServerBus,
  createDovetailServer,
  dovetailRoutes,
  listen,
  nodeServer,
} from '../src/index.ts'
import type { BusMessage, DovetailServer, ServerBus } from '../src/index.ts'

let running: { close(): Promise<void> } | undefined
afterEach(async () => {
  await running?.close()
  running = undefined
})

async function start(server: DovetailServer = createDovetailServer()) {
  const listening = await listen(server, { port: 0 })
  running = listening
  return listening
}

/** The events of an SSE response. A small reader: the server package has no SSE client. */
async function* parseSse(body: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true })
    let end: number
    while ((end = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      const field = (name: string) =>
        block
          .split('\n')
          .filter(line => line.startsWith(`${name}:`))
          .map(line => line.slice(name.length + 1).trimStart())
      if (field('data').length)
        yield { event: field('event')[0] ?? 'message', data: field('data').join('\n') }
    }
  }
}

/** A raw WebSocket client that keeps each frame in a queue. */
async function socket(url: string) {
  const ws = new WebSocket(url)
  const frames: unknown[] = []
  const waiters: ((frame: unknown) => void)[] = []
  ws.addEventListener('message', event => {
    const frame = JSON.parse(String(event.data))
    const waiter = waiters.shift()
    if (waiter) waiter(frame)
    else frames.push(frame)
  })
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve)
    ws.addEventListener('error', reject)
  })
  return {
    ws,
    next: () =>
      new Promise(resolve => (frames.length ? resolve(frames.shift()) : waiters.push(resolve))),
  }
}

describe('the WebSocket endpoint', () => {
  it('speaks the protocol, and answers a frame that is not valid with an error', async () => {
    const { url } = await start()
    const c = await socket(`${url.replace('http', 'ws')}/ws`)
    c.ws.send('{"type":"hello","versions":[1]}')
    expect(await c.next()).toMatchObject({ type: 'welcome', version: 1 })
    c.ws.send('{"type":"join","id":"r1"}')
    expect(await c.next()).toMatchObject({ type: 'error', code: 'invalid-message' })
    c.ws.close()
  })
})

describe('the WebSocket limits (S6)', () => {
  it('closes a socket with 1009 when a frame is over maxMessageBytes, also with the ws of the host', async () => {
    const server = createDovetailServer({ limits: { maxMessageBytes: 64 } })
    // A host that mounts the routes with its own ws server, with no maxPayload.
    const wss = new WebSocketServer({ noServer: true })
    const port = await new Promise<number>(resolve => {
      const http = serve(
        {
          fetch: new Hono().route('/', dovetailRoutes(server)).fetch,
          port: 0,
          websocket: { server: wss },
        },
        info => resolve(info.port),
      )
      running = {
        close: () =>
          new Promise(done => {
            server.close()
            wss.close()
            http.close(() => done())
          }),
      }
    })
    const c = await socket(`ws://localhost:${port}/ws`)
    const closed = new Promise<number>(resolve =>
      c.ws.addEventListener('close', e => resolve(e.code)),
    )
    c.ws.send('x'.repeat(1000))
    expect(await closed).toBe(1009)
  })

  it('pings each socket, and ends a socket that does not answer', async () => {
    const { url } = await start(createDovetailServer({ limits: { pingMs: 50 } }))
    const live = new NodeSocket(`${url.replace('http', 'ws')}/ws`)
    const dead = new NodeSocket(`${url.replace('http', 'ws')}/ws`, { autoPong: false })
    let pings = 0
    live.on('ping', () => pings++)
    const deadClosed = new Promise(resolve => dead.on('close', resolve))
    await deadClosed
    expect(pings).toBeGreaterThan(0)
    expect(live.readyState).toBe(NodeSocket.OPEN)
    live.close()
  })
})

describe('the SSE endpoint', () => {
  it('opens a stream with a connection id, and takes frames by POST', async () => {
    const { url } = await start()
    const abort = new AbortController()
    const response = await fetch(`${url}/sse`, { signal: abort.signal })
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const events = parseSse(response.body as ReadableStream<Uint8Array>)
    const open = (await events.next()).value
    expect(open?.event).toBe('open')
    const id = JSON.parse(open?.data ?? '{}').connection as string
    const post = (body: string, connection = id) =>
      fetch(`${url}/sse`, { method: 'POST', body, headers: { 'dovetail-connection': connection } })
    expect((await post('{"type":"hello","versions":[1]}')).status).toBe(202)
    expect(JSON.parse((await events.next()).value?.data ?? '')).toMatchObject({ type: 'welcome' })
    expect((await post('{}', 'nope')).status).toBe(404)
    // The id is not in the URL, so it does not go to the access logs (S14).
    expect((await fetch(`${url}/sse/${id}`, { method: 'POST', body: '{}' })).status).toBe(404)
    abort.abort()
  })

  it('refuses a POST that is larger than the message limit', async () => {
    const server = createDovetailServer({ limits: { maxMessageBytes: 64 } })
    const { url } = await start(server)
    const abort = new AbortController()
    const response = await fetch(`${url}/sse`, { signal: abort.signal })
    const events = parseSse(response.body as ReadableStream<Uint8Array>)
    const id = JSON.parse((await events.next()).value?.data ?? '{}').connection as string
    const big = await fetch(`${url}/sse`, {
      method: 'POST',
      body: 'x'.repeat(1000),
      headers: { 'dovetail-connection': id },
    })
    expect(big.status).toBe(413)
    abort.abort()
  })

  it('needs the Authorization header of the stream on each POST (S14)', async () => {
    const { url } = await start()
    const abort = new AbortController()
    const response = await fetch(`${url}/sse`, {
      signal: abort.signal,
      headers: { authorization: 'Bearer t1' },
    })
    const events = parseSse(response.body as ReadableStream<Uint8Array>)
    const id = JSON.parse((await events.next()).value?.data ?? '{}').connection as string
    const post = (headers: Record<string, string>) =>
      fetch(`${url}/sse`, {
        method: 'POST',
        body: '{"type":"ping","id":"p1"}',
        headers: { 'dovetail-connection': id, ...headers },
      })
    expect((await post({})).status).toBe(403)
    expect((await post({ authorization: 'Bearer t2' })).status).toBe(403)
    expect((await post({ authorization: 'Bearer t1' })).status).toBe(202)
    abort.abort()
  })

  it('answers 503 to a new stream over maxConnections', async () => {
    const { url } = await start(createDovetailServer({ limits: { maxConnections: 1 } }))
    const abort = new AbortController()
    const first = await fetch(`${url}/sse`, { signal: abort.signal })
    await parseSse(first.body as ReadableStream<Uint8Array>).next()
    expect((await fetch(`${url}/sse`)).status).toBe(503)
    abort.abort()
  })

  it('closes the session when the client stops the stream', async () => {
    const server = createDovetailServer()
    const { url } = await start(server)
    const abort = new AbortController()
    const response = await fetch(`${url}/sse`, { signal: abort.signal })
    await parseSse(response.body as ReadableStream<Uint8Array>).next()
    expect(server.connections).toBe(1)
    abort.abort()
    await expect.poll(() => server.connections).toBe(0)
  })
})

/**
 * A bus that gives each message to the listeners 20 ms after `publish` resolves, in the order of
 * the publishes of all servers. Postgres NOTIFY acts so: the commit comes before the delivery.
 */
class LateBus implements ServerBus {
  readonly #memory = new MemoryServerBus()
  #queue = Promise.resolve()

  get listeners(): number {
    return this.#memory.listeners
  }

  async publish(message: BusMessage): Promise<void> {
    this.#queue = this.#queue
      .then(() => new Promise(resolve => setTimeout(resolve, 20)))
      .then(() => this.#memory.publish(message))
  }

  subscribe(listener: (message: BusMessage) => void): () => void {
    return this.#memory.subscribe(listener)
  }
}

describe('an SSE client that does not read', () => {
  it('ends the response and its socket after a short time', async () => {
    const server = createDovetailServer({
      limits: { maxBufferedBytes: 10_000_000 },
      onWarning: () => {},
    })
    const http = nodeServer(server) as HttpServer
    await new Promise<void>(resolve => http.listen(0, resolve))
    running = { close: () => new Promise(done => http.close(() => done())) }
    const { port } = http.address() as AddressInfo
    const wire = connect(port, '127.0.0.1')
    wire.write('GET /sse HTTP/1.1\r\nHost: x\r\n\r\n')
    const id = await new Promise<string>(resolve =>
      wire.on('data', data => {
        const match = /"connection":"([^"]+)"/.exec(String(data))
        if (match?.[1]) resolve(match[1])
      }),
    )
    const post = (message: unknown) =>
      fetch(`http://127.0.0.1:${port}/sse`, {
        method: 'POST',
        headers: { 'dovetail-connection': id, connection: 'close' },
        body: JSON.stringify(message),
      })
    await post({ type: 'hello', versions: [1] })
    await post({ type: 'join', id: 'j', room: 'n' })
    wire.pause()
    const text = 'x'.repeat(900_000)
    for (let i = 0; i < 40 && server.connections > 0; i++) {
      server.publish('n', { data: { type: 'note', id: '1', attributes: { text } } })
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(server.connections).toBe(0)
    const open = () =>
      new Promise<number>(resolve => http.getConnections((_error, count) => resolve(count)))
    expect(await open()).toBe(1)
    await expect.poll(open, { timeout: 8000 }).toBe(0)
    wire.destroy()
  }, 10_000)
})

describe('listen', () => {
  it('rejects when the port is in use', async () => {
    const { port } = await start()
    const server = createDovetailServer()
    await expect(listen(server, { port })).rejects.toThrow(/EADDRINUSE/)
  })
})

describe('the SSE endpoint on two servers (ADR 0028)', () => {
  /** Two servers on one bus, each one on its own port. */
  async function twoServers(bus: ServerBus) {
    const a = await listen(createDovetailServer({ bus }), { port: 0 })
    const b = await listen(createDovetailServer({ bus }), { port: 0 })
    running = { close: async () => void (await Promise.all([a.close(), b.close()])) }
    return { a, b }
  }

  async function stream(url: string, headers: Record<string, string> = {}) {
    const abort = new AbortController()
    const response = await fetch(`${url}/sse`, { signal: abort.signal, headers })
    const events = parseSse(response.body as ReadableStream<Uint8Array>)
    const id = JSON.parse((await events.next()).value?.data ?? '{}').connection as string
    return {
      abort,
      events,
      id,
      next: async () => JSON.parse((await events.next()).value?.data ?? 'null') as unknown,
    }
  }

  const post = (url: string, id: string, body: string, headers: Record<string, string> = {}) =>
    fetch(`${url}/sse`, {
      method: 'POST',
      body,
      headers: { 'dovetail-connection': id, ...headers },
    })
  const HELLO = '{"type":"hello","versions":[1]}'
  const ping = (id: string) => JSON.stringify({ type: 'ping', id })

  it('takes a POST on each server, and keeps the order of the frames', async () => {
    const { a, b } = await twoServers(new LateBus())
    const s = await stream(a.url)
    expect((await post(b.url, s.id, HELLO)).status).toBe(202)
    expect(await s.next()).toMatchObject({ type: 'welcome' })
    // A POST on the server of the stream must not go before a POST on the other server.
    for (const [url, id] of [
      [b.url, 'p1'],
      [a.url, 'p2'],
      [b.url, 'p3'],
      [a.url, 'p4'],
    ] as const)
      expect((await post(url, s.id, ping(id))).status).toBe(202)
    const pongs = [await s.next(), await s.next(), await s.next(), await s.next()]
    expect(pongs).toEqual(['p1', 'p2', 'p3', 'p4'].map(ref => ({ type: 'pong', ref })))
    s.abort.abort()
  })

  it('closes the stream when a POST has another Authorization header, and sends no token on the bus', async () => {
    const bus = new MemoryServerBus()
    const sent: BusMessage[] = []
    bus.subscribe(message => sent.push(message))
    const { a, b } = await twoServers(bus)
    const s = await stream(a.url, { authorization: 'Bearer secret-one' })
    const auth = { authorization: 'Bearer secret-one' }
    expect((await post(b.url, s.id, HELLO, auth)).status).toBe(202)
    expect(await s.next()).toMatchObject({ type: 'welcome' })
    expect((await post(b.url, s.id, ping('p1'), { authorization: 'Bearer two' })).status).toBe(202)
    expect((await s.events.next()).done).toBe(true)
    expect(JSON.stringify(sent)).not.toContain('secret-one')
    expect(sent.find(m => m.type === 'frame')).toMatchObject({
      connection: s.id,
      auth: expect.stringMatching(/^[0-9a-f]{64}$/),
    })
  })

  it('answers 503 when the bus does not take the frame', async () => {
    const failing: ServerBus = {
      publish: () => Promise.reject(new Error('the bus is down')),
      subscribe: () => () => {},
    }
    const errors: unknown[] = []
    const server = createDovetailServer({ bus: failing, onError: error => errors.push(error) })
    const { url } = await start(server)
    const s = await stream(url)
    expect((await post(url, s.id, HELLO)).status).toBe(503)
    expect(errors).toEqual([new Error('the bus is down')])
    s.abort.abort()
  })

  it('listens to the bus only while the server has a stream', async () => {
    const bus = new MemoryServerBus()
    const { a } = await twoServers(bus)
    expect(bus.listeners).toBe(2)
    const s = await stream(a.url)
    expect(bus.listeners).toBe(3)
    s.abort.abort()
    await expect.poll(() => bus.listeners).toBe(2)
  })
})

describe('nodeServer', () => {
  it('gives the HTTP server of the routes with the WebSocket, before it listens', async () => {
    const server = createDovetailServer()
    const http = nodeServer(server, { path: '/dovetail' })
    expect(http.listening).toBe(false)
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
    running = {
      close: () =>
        new Promise(done => {
          server.close()
          http.close(() => done())
        }),
    }
    const { port } = http.address() as AddressInfo
    const c = await socket(`ws://127.0.0.1:${port}/dovetail/ws`)
    c.ws.send('{"type":"hello","versions":[1]}')
    expect(await c.next()).toMatchObject({ type: 'welcome', version: 1 })
    c.ws.close()
  })
})

describe('the notification endpoints', () => {
  const payload = {
    verb: 'commented',
    actor: { type: 'user', id: 'u1' },
    target: { type: 'note', id: '7' },
  }

  it('lists pages of notifications and marks all as read, for the user of the token', async () => {
    const server = createDovetailServer({
      authenticate: token => (token === 'secret-u2' ? { id: 'u2' } : null),
    })
    const { url } = await start(server)
    for (let i = 0; i < 3; i++) await server.notify('u2', { ...payload, id: `n${i}` })
    await server.notify('u3', payload)
    const get = (query: string, token = 'secret-u2') =>
      fetch(`${url}/notifications${query}`, { headers: { authorization: `Bearer ${token}` } })
    const first = await get('?limit=2')
    expect(first.headers.get('content-type')).toContain('application/vnd.api+json')
    const page = await first.json()
    expect(page.data.map((n: { id: string }) => n.id)).toEqual(['n2', 'n1'])
    expect(page.meta).toEqual({ next: 'n1', unread: 3 })
    const second = await (await get(`?limit=2&before=${page.meta.next}`)).json()
    expect(second.data.map((n: { id: string }) => n.id)).toEqual(['n0'])
    const read = await fetch(`${url}/notifications/read-all`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret-u2' },
    })
    expect(await read.json()).toEqual({ meta: { updated: 3 } })
    expect((await (await get('?filter=unread')).json()).data).toEqual([])
  })

  it('answers 401 with no user, and the answer does not show the token', async () => {
    const server = createDovetailServer({ authenticate: () => null })
    const { url } = await start(server)
    const response = await fetch(`${url}/notifications`, {
      headers: { authorization: 'Bearer leaked-token' },
    })
    expect(response.status).toBe(401)
    expect(await response.text()).not.toContain('leaked-token')
  })

  it('answers 400 for a filter that is not known', async () => {
    const server = createDovetailServer({ authenticate: () => ({ id: 'u1' }) })
    const { url } = await start(server)
    const response = await fetch(`${url}/notifications?filter=nope`, {
      headers: { authorization: 'Bearer t1' },
    })
    expect(response.status).toBe(400)
  })
})
