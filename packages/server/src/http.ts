// The HTTP side of the server, on Hono: the WebSocket endpoint, the SSE endpoint and the
// notification endpoints (ADR 0012). `nodeServer` gives them as a Node HTTP server with `ws`, for
// a Vercel Function (ADR 0028), and `listen` serves them on a port.
import { createHash } from 'node:crypto'
import type { Server as HttpServer, ServerResponse } from 'node:http'
import { createAdaptorServer, upgradeWebSocket } from '@hono/node-server'
import type { HttpBindings, ServerType } from '@hono/node-server'
import { Hono } from 'hono'
import type { Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { streamSSE } from 'hono/streaming'
import { WebSocketServer } from 'ws'
import type { BusMessage } from './bus'
import type { DovetailServer, User } from './server'
import { TextSocket } from './socket'
import { attachSocketIo } from './socketio'
import type { SocketIoServerOptions } from './socketio'

const JSON_API = { 'content-type': 'application/vnd.api+json' }

/** The parts of a `ws` socket (the `raw` of the Hono context on Node) that the routes use. */
interface NodeSocket {
  bufferedAmount: number
  ping(): void
  terminate(): void
  on(event: 'pong', listener: () => void): unknown
}

const isNodeSocket = (raw: unknown): raw is NodeSocket =>
  typeof raw === 'object' && raw !== null && 'ping' in raw && 'terminate' in raw

/** An interval that does not keep the process alive. */
function every(ms: number, run: () => void): ReturnType<typeof setInterval> {
  const timer = setInterval(run, ms)
  timer.unref?.()
  return timer
}
const FILTERS = ['unread', 'all', 'archived'] as const
/** A comment line keeps an idle SSE stream open through proxies. */
const HEARTBEAT_MS = 15_000

/** The time in ms for the client to read the end of an SSE stream that the server closed. */
const LINGER_MS = 5000

/** Ends the socket of a response when the client does not read the end of it. */
function endLater(outgoing: ServerResponse | undefined): void {
  if (!outgoing || outgoing.closed) return
  const timer = setTimeout(() => outgoing.destroy(), LINGER_MS)
  timer.unref?.()
  outgoing.once('close', () => clearTimeout(timer))
}

/** The SHA-256 (hex) of an `Authorization` header. The streams and the bus keep only this. */
const digest = (header: string) => createHash('sha256').update(header).digest('hex')

/**
 * The routes of a Dovetail server, to mount in a Hono app:
 *
 * - `GET /ws`: the WebSocket endpoint. It needs the `ws` server of `listen` (or of your own
 *   `serve` call with `websocket`).
 * - `GET /sse` and `POST /sse`: the SSE endpoint. Each POST names its stream in the
 *   `Dovetail-Connection` header, and has the `Authorization` header of the stream. With a bus,
 *   each POST goes on the bus to the server of its stream, so a POST can go to each server.
 * - `GET /notifications` and `POST /notifications/read-all`: the notifications of the user of
 *   the `Authorization: Bearer <token>` header.
 */
export function dovetailRoutes<U extends User>(server: DovetailServer<U>): Hono {
  const app = new Hono()
  /** The open SSE streams: the socket, the digest of the `Authorization` header and the end. */
  const streams = new Map<string, { socket: TextSocket; auth: string; end: () => void }>()
  // With a bus, the routes listen to it while they have a stream (ADR 0028).
  const bus = server.bus
  let unsubscribe: (() => void) | undefined
  const fromBus = (message: BusMessage) => {
    if (message.type !== 'frame') return
    const stream = streams.get(message.connection)
    if (!stream) return
    // The server cannot answer 403 to a POST of another server, so it ends the stream. The
    // client then connects again, as after a POST that fails.
    if (message.auth !== stream.auth) return stream.end()
    stream.socket.receive(message.text)
  }

  app.get(
    '/ws',
    upgradeWebSocket(() => {
      let socket: TextSocket | undefined
      let pinger: ReturnType<typeof setInterval> | undefined
      return {
        onOpen(_event, ws) {
          const raw = isNodeSocket(ws.raw) ? ws.raw : undefined
          socket = new TextSocket(
            {
              send: text => ws.send(text),
              close: (code, reason) => ws.close(code, reason),
              buffered: () => raw?.bufferedAmount ?? 0,
            },
            server.limits,
          )
          if (raw) {
            // A socket that does not answer a ping in one interval is dead: end it.
            let alive = true
            raw.on('pong', () => (alive = true))
            pinger = every(server.limits.pingMs, () => {
              if (!alive) return raw.terminate()
              alive = false
              raw.ping()
            })
          }
          server.accept(socket)
        },
        onMessage(event, ws) {
          // The ws server of the host can have no maxPayload, so check the size here too.
          const data = typeof event.data === 'string' ? event.data : ''
          if (data.length > server.limits.maxMessageBytes) return ws.close(1009, 'too large')
          // A binary frame is not JSON text, so it gets an `invalid-message` error.
          socket?.receive(data)
        },
        onClose(event) {
          clearInterval(pinger)
          socket?.closed({ code: event.code, reason: event.reason, wasClean: event.wasClean })
        },
      }
    }),
  )

  app.get('/sse', c => {
    if (server.connections >= server.limits.maxConnections) {
      return c.json({ errors: [{ status: '503', title: 'Too many connections' }] }, 503, JSON_API)
    }
    return streamSSE(c, async stream => {
      const id = crypto.randomUUID()
      let end = () => {}
      const ended = new Promise<void>(resolve => (end = resolve))
      // The bytes that the client did not read yet: a write resolves when the stream takes it.
      let buffered = 0
      const socket = new TextSocket(
        {
          send: text => {
            buffered += text.length
            void stream.writeSSE({ data: text }).then(() => (buffered -= text.length))
          },
          close: () => end(),
          buffered: () => buffered,
        },
        server.limits,
      )
      stream.onAbort(() => end())
      // Before the `open` event, so the first POST finds the stream (also on the bus).
      streams.set(id, { socket, auth: digest(c.req.header('authorization') ?? ''), end })
      if (bus && !unsubscribe) unsubscribe = bus.subscribe(fromBus)
      server.accept(socket)
      await stream.writeSSE({ event: 'open', data: JSON.stringify({ connection: id }) })
      const heartbeat = every(HEARTBEAT_MS, () => void stream.write(': ping\n\n'))
      await ended
      endLater((c.env as Partial<HttpBindings> | undefined)?.outgoing)
      clearInterval(heartbeat)
      streams.delete(id)
      if (streams.size === 0) {
        unsubscribe?.()
        unsubscribe = undefined
      }
      socket.closed({ code: 1001, reason: 'the stream closed', wasClean: false })
    })
  })

  // The connection id is a secret, so it goes in a header: a URL goes to the access logs.
  app.post('/sse', bodyLimit({ maxSize: server.limits.maxMessageBytes }), async c => {
    const connection = c.req.header('dovetail-connection') ?? ''
    const auth = digest(c.req.header('authorization') ?? '')
    if (bus) {
      // Each frame goes on the bus, also for a stream of this server. Thus a frame does not go
      // before a frame that the client sent earlier to another server.
      const sent = await server.sendFrame({ connection, auth, text: await c.req.text() })
      if (!sent) return c.json({ errors: [{ status: '503', title: 'Service Unavailable' }] }, 503)
      return c.body(null, 202)
    }
    const stream = streams.get(connection)
    if (!stream) return c.json({ errors: [{ status: '404', title: 'Not found' }] }, 404)
    if (auth !== stream.auth)
      return c.json({ errors: [{ status: '403', title: 'Forbidden' }] }, 403)
    stream.socket.receive(await c.req.text())
    return c.body(null, 202)
  })

  const user = async (c: Context) => {
    const header = c.req.header('authorization') ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7) : undefined
    return server.authenticate(token)
  }
  const unauthorized = (c: Context) =>
    c.json({ errors: [{ status: '401', title: 'Unauthorized' }] }, 401, JSON_API)

  app.get('/notifications', async c => {
    const who = await user(c)
    if (!who) return unauthorized(c)
    const filter = c.req.query('filter') ?? 'all'
    if (!(FILTERS as readonly string[]).includes(filter)) {
      return c.json({ errors: [{ status: '400', title: 'Unknown filter' }] }, 400, JSON_API)
    }
    const limit = Number(c.req.query('limit') ?? 20)
    const page = await server.notifications.list(who.id, {
      filter: filter as (typeof FILTERS)[number],
      before: c.req.query('before'),
      limit: Number.isFinite(limit) ? limit : 20,
    })
    const unread = await server.notifications.unreadCount(who.id)
    return c.json({ data: page.data, meta: { next: page.next, unread } }, 200, JSON_API)
  })

  app.post('/notifications/read-all', async c => {
    const who = await user(c)
    if (!who) return unauthorized(c)
    return c.json({ meta: { updated: await server.markAllRead(who.id) } }, 200, JSON_API)
  })

  return app
}

export interface NodeServerOptions {
  /** The path of the routes. Default `/`. */
  path?: string
  /**
   * The Socket.IO endpoint, at `socket.io` under `path`. Give `false` for no such endpoint, or
   * Socket.IO server options, as `cors`. Default: the endpoint with the Socket.IO defaults.
   */
  socketIo?: boolean | SocketIoServerOptions
}

/**
 * The Node HTTP server of the routes, its `ws` server for the WebSocket upgrade and its
 * Socket.IO server. `stop` closes the two socket servers.
 */
function build<U extends User>(server: DovetailServer<U>, options: NodeServerOptions) {
  const path = options.path ?? '/'
  const app = new Hono().route(path, dovetailRoutes(server))
  const wss = new WebSocketServer({ noServer: true, maxPayload: server.limits.maxMessageBytes })
  const http = createAdaptorServer({ fetch: app.fetch, websocket: { server: wss } })
  const socketIo = options.socketIo ?? true
  const io =
    socketIo === false
      ? undefined
      : attachSocketIo(http as HttpServer, server, {
          path: `${path === '/' ? '' : path}/socket.io`,
          io: socketIo === true ? undefined : socketIo,
        })
  const stop = () => {
    wss.close()
    io?.disconnectSockets(true)
    io?.engine.close()
  }
  return { http, stop }
}

/**
 * The Node HTTP server of the routes of `server`, with the WebSocket upgrade, before it listens.
 * A Vercel Function exports it as its default export (ADR 0028). The `ws` server stops when the
 * HTTP server closes.
 */
export function nodeServer<U extends User>(
  server: DovetailServer<U>,
  options: NodeServerOptions = {},
): ServerType {
  const { http, stop } = build(server, options)
  http.on('close', stop)
  return http
}

export interface ListenOptions extends NodeServerOptions {
  /** Default 3000. Give 0 for a free port. */
  port?: number
  hostname?: string
}

export interface Listening {
  port: number
  /** The base URL of the routes, as `http://localhost:3000/dovetail`. */
  url: string
  /** Closes each connection and stops the server. */
  close(): Promise<void>
}

/** Serves the routes of `server` on Node. Rejects when it cannot listen, as on a port in use. */
export function listen<U extends User>(
  server: DovetailServer<U>,
  options: ListenOptions = {},
): Promise<Listening> {
  const path = options.path ?? '/'
  const { http, stop } = build(server, options)
  return new Promise((resolve, reject) => {
    const failed = (error: Error) => {
      stop()
      reject(error)
    }
    http.once('error', failed)
    http.listen(options.port ?? 3000, options.hostname, () => {
      http.off('error', failed)
      const address = http.address()
      const port = typeof address === 'object' && address ? address.port : (options.port ?? 3000)
      const base = `http://${options.hostname ?? 'localhost'}:${port}`
      resolve({
        port,
        url: path === '/' ? base : `${base}${path}`,
        close: () =>
          new Promise(done => {
            server.close()
            stop()
            http.close(() => done())
            // An SSE stream stays open, so close each connection now.
            if ('closeAllConnections' in http) http.closeAllConnections()
          }),
      })
    })
  })
}
