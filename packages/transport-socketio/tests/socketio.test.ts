import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Server } from 'socket.io'
import type { Socket } from 'socket.io'
import { afterEach, describe, expect, it } from 'vitest'
import type { CloseInfo, ServerMessage } from '@dovetail-ts/protocol'
import { createDovetailServer, listen } from '../../server/src/index.ts'
import { SocketIoTransport } from '../src/index.ts'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function nodeServer() {
  const listening = await listen(createDovetailServer(), { port: 0, path: '/dovetail' })
  cleanups.push(() => listening.close())
  return `${listening.url}/socket.io`
}

/** A bare Socket.IO server on a free port, with one handler for each connection. */
async function ioServer(onConnection: (socket: Socket) => void) {
  const http = createServer()
  const io = new Server(http, { path: '/io' })
  io.on('connection', onConnection)
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise<void>(done => void io.close(() => done())))
  return `http://127.0.0.1:${(http.address() as AddressInfo).port}/io`
}

const nextMessage = (transport: SocketIoTransport) =>
  new Promise<ServerMessage>(resolve => {
    const stop = transport.onMessage(message => {
      stop()
      resolve(message)
    })
  })

const nextClose = (transport: SocketIoTransport) =>
  new Promise<CloseInfo>(resolve => transport.onClose(resolve))

describe('SocketIoTransport', () => {
  it('opens, sends and gets messages of the Node server', async () => {
    const transport = new SocketIoTransport({ url: await nodeServer() })
    expect(transport.isOpen).toBe(false)
    await transport.open()
    expect(transport.isOpen).toBe(true)
    const welcome = nextMessage(transport)
    transport.send({ type: 'hello', versions: [1] })
    expect(await welcome).toMatchObject({ type: 'welcome', version: 1 })
    const error = nextMessage(transport)
    transport.sendText('{"type":"join"}')
    expect(await error).toMatchObject({ type: 'error', code: 'invalid-message' })
    const closed = nextClose(transport)
    transport.close(1000, 'bye')
    expect(await closed).toMatchObject({ code: 1000, reason: 'bye', wasClean: true })
    expect(transport.isOpen).toBe(false)
    expect(() => transport.send({ type: 'ping', id: 'p' })).toThrow(/not open/)
  })

  it('works on HTTP long-polling alone', async () => {
    const transport = new SocketIoTransport({
      url: await nodeServer(),
      options: { transports: ['polling'] },
    })
    await transport.open()
    cleanups.push(() => transport.close())
    const welcome = nextMessage(transport)
    transport.send({ type: 'hello', versions: [1] })
    expect(await welcome).toMatchObject({ type: 'welcome', version: 1 })
  })

  it('opens only once', async () => {
    const transport = new SocketIoTransport({ url: await nodeServer() })
    await transport.open()
    cleanups.push(() => transport.close())
    await expect(transport.open()).rejects.toThrow(/open only once/)
  })

  it('rejects open when the server is not there', async () => {
    const transport = new SocketIoTransport({ url: 'http://127.0.0.1:9/socket.io' })
    await expect(transport.open()).rejects.toThrow(/could not open/)
    expect(transport.isOpen).toBe(false)
  })

  it('closes with 1007 when the server sends a frame that is not valid', async () => {
    const url = await ioServer(socket => socket.emit('frame', '{"type":"welcome"}'))
    const transport = new SocketIoTransport({ url })
    const closed = nextClose(transport)
    await transport.open()
    expect(await closed).toMatchObject({ code: 1007 })
  })

  it('closes with 1007 when a frame is not a string', async () => {
    const url = await ioServer(socket => socket.emit('frame', { type: 'welcome', version: 1 }))
    const transport = new SocketIoTransport({ url })
    const closed = nextClose(transport)
    await transport.open()
    expect(await closed).toMatchObject({ code: 1007 })
  })

  it('reports a close by the server, with the code of its close event', async () => {
    const url = await ioServer(socket => {
      socket.emit('close', { code: 4000, reason: 'go away' })
      socket.disconnect(true)
    })
    const transport = new SocketIoTransport({ url })
    const closed = nextClose(transport)
    await transport.open()
    expect(await closed).toMatchObject({ code: 4000, reason: 'go away', wasClean: true })
  })

  it('reports a disconnect with no close event as 1006', async () => {
    const url = await ioServer(socket => socket.disconnect(true))
    const transport = new SocketIoTransport({ url })
    const closed = nextClose(transport)
    await transport.open()
    expect(await closed).toMatchObject({ code: 1006, wasClean: false })
  })

  it('closes a socket that is still opening, and rejects the open', async () => {
    const transport = new SocketIoTransport({ url: await nodeServer() })
    const opening = transport.open()
    transport.close()
    await expect(opening).rejects.toThrow(/closed while it opened/)
    expect(transport.isOpen).toBe(false)
  })

  it('does not connect again after a close', async () => {
    let connections = 0
    const url = await ioServer(socket => {
      connections += 1
      socket.disconnect(true)
    })
    const transport = new SocketIoTransport({ url })
    const closed = nextClose(transport)
    await transport.open()
    await closed
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(connections).toBe(1)
  })
})
