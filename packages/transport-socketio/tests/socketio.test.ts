import { describe, expect, it } from 'vitest'
import type { CloseInfo, ServerMessage } from '@dovetail-ts/protocol'
import { SocketIoTransport } from '../src/index.ts'
import type { SocketIoManager, SocketIoSocket } from '../src/index.ts'

type Listener = (...args: never[]) => void

/** A Socket.IO manager in memory: the test plays the server. */
function fakeManager() {
  const emitted: unknown[][] = []
  const listeners = new Map<string, Listener[]>()
  const state = { namespace: '', options: undefined as unknown, connects: 0, disconnects: 0 }
  const socket: SocketIoSocket = {
    connect: () => void state.connects++,
    disconnect: () => void state.disconnects++,
    emit: (...args: unknown[]) => void emitted.push(args),
    on: (event, listener) => void listeners.set(event, [...(listeners.get(event) ?? []), listener]),
    off: () => void listeners.clear(),
  }
  const manager: SocketIoManager = {
    socket: (namespace, options) => {
      state.namespace = namespace
      state.options = options
      return socket
    },
  }
  /** Calls the listeners of an event, as Socket.IO does when the server sends it. */
  const fire = (event: string, ...args: unknown[]) => {
    for (const listener of listeners.get(event) ?? [])
      (listener as (...a: unknown[]) => void)(...args)
  }
  return { manager, emitted, state, fire, listeners }
}

async function opened(fake = fakeManager()) {
  const transport = new SocketIoTransport({ manager: fake.manager })
  const opening = transport.open()
  fake.fire('connect')
  await opening
  return { transport, fake }
}

describe('SocketIoTransport', () => {
  it('connects a socket of the /dovetail namespace and opens on `connect`', async () => {
    const fake = fakeManager()
    const transport = new SocketIoTransport({ manager: fake.manager, auth: { app: 'demo' } })
    const opening = transport.open()
    expect(fake.state).toMatchObject({ namespace: '/dovetail', connects: 1 })
    expect(fake.state.options).toEqual({ auth: { app: 'demo' } })
    expect(transport.isOpen).toBe(false)
    fake.fire('connect')
    await opening
    expect(transport.isOpen).toBe(true)
  })

  it('uses the namespace of the options', async () => {
    const fake = fakeManager()
    const transport = new SocketIoTransport({ manager: fake.manager, namespace: '/sync' })
    void transport.open()
    expect(fake.state.namespace).toBe('/sync')
  })

  it('rejects open on `connect_error`, and stops the socket', async () => {
    const fake = fakeManager()
    const transport = new SocketIoTransport({ manager: fake.manager })
    const opening = transport.open()
    fake.fire('connect_error', new Error('refused'))
    await expect(opening).rejects.toThrow(/could not connect/)
    expect(transport.isOpen).toBe(false)
    expect(fake.state.disconnects).toBe(1)
    expect(fake.listeners.size).toBe(0)
  })

  it('opens only once', async () => {
    const { transport } = await opened()
    await expect(transport.open()).rejects.toThrow(/open only once/)
  })

  it('needs a url or a manager', () => {
    expect(() => new SocketIoTransport({})).toThrow(/give url or manager/)
  })

  it('sends each frame as the string argument of the event `dovetail`', async () => {
    const { transport, fake } = await opened()
    transport.send({ type: 'ping', id: 'p1' })
    transport.sendText('{"type":"ping","id":"p2"}')
    expect(fake.emitted).toEqual([
      ['dovetail', '{"type":"ping","id":"p1"}'],
      ['dovetail', '{"type":"ping","id":"p2"}'],
    ])
  })

  it('refuses to send when it is not open', () => {
    const transport = new SocketIoTransport({ manager: fakeManager().manager })
    expect(() => transport.send({ type: 'ping', id: 'p1' })).toThrow(/not open/)
  })

  it('parses each frame of the event `dovetail`', async () => {
    const { transport, fake } = await opened()
    const got: ServerMessage[] = []
    transport.onMessage(message => got.push(message))
    fake.fire('dovetail', '{"type":"pong","ref":"p1"}')
    expect(got).toEqual([{ type: 'pong', ref: 'p1' }])
  })

  it('closes with 1007 on a frame that is not valid, and disconnects', async () => {
    const { transport, fake } = await opened()
    const closed = new Promise<CloseInfo>(resolve => transport.onClose(resolve))
    fake.fire('dovetail', '{"type":"pong"}')
    expect(await closed).toMatchObject({ code: 1007, wasClean: false })
    expect(transport.isOpen).toBe(false)
    expect(fake.state.disconnects).toBe(1)
  })

  it('closes with 1007 on a frame that is not a string', async () => {
    const { transport, fake } = await opened()
    const closed = new Promise<CloseInfo>(resolve => transport.onClose(resolve))
    fake.fire('dovetail', { type: 'pong', ref: 'p1' })
    expect(await closed).toMatchObject({ code: 1007 })
  })

  it('applies the limits of the options to the frames of the server', async () => {
    const fake = fakeManager()
    const transport = new SocketIoTransport({
      manager: fake.manager,
      limits: { maxMessageBytes: 10 },
    })
    const opening = transport.open()
    fake.fire('connect')
    await opening
    const closed = new Promise<CloseInfo>(resolve => transport.onClose(resolve))
    fake.fire('dovetail', '{"type":"pong","ref":"p1"}')
    expect(await closed).toMatchObject({ code: 1007 })
  })

  it('gives the code and the reason of `dovetail:close`', async () => {
    const { transport, fake } = await opened()
    const closed = new Promise<CloseInfo>(resolve => transport.onClose(resolve))
    fake.fire('dovetail:close', { code: 1008, reason: 'unauthorized' })
    expect(await closed).toEqual({ code: 1008, reason: 'unauthorized', wasClean: true })
    // The disconnect of the server comes after the event: it does not close the transport again.
    fake.fire('disconnect', 'io server disconnect')
    expect(fake.state.disconnects).toBe(1)
  })

  it('gives 1000 for a disconnect of the server with no `dovetail:close`', async () => {
    const { transport, fake } = await opened()
    const closed = new Promise<CloseInfo>(resolve => transport.onClose(resolve))
    fake.fire('disconnect', 'io server disconnect')
    expect(await closed).toEqual({ code: 1000, reason: 'io server disconnect', wasClean: true })
  })

  it('gives 1006 for each other disconnect reason', async () => {
    for (const reason of ['transport close', 'transport error', 'ping timeout', 'parse error']) {
      const { transport, fake } = await opened()
      const closed = new Promise<CloseInfo>(resolve => transport.onClose(resolve))
      fake.fire('disconnect', reason)
      expect(await closed).toEqual({ code: 1006, reason, wasClean: false })
      // The socket must not connect again by itself: the Connection makes a new transport.
      expect(fake.state.disconnects).toBe(1)
      expect(fake.listeners.size).toBe(0)
    }
  })

  it('ignores a code in `dovetail:close` that is not a number', async () => {
    const { transport, fake } = await opened()
    const closed = new Promise<CloseInfo>(resolve => transport.onClose(resolve))
    fake.fire('dovetail:close', { code: 'x', reason: 42 })
    expect(await closed).toEqual({ code: 1000, reason: '', wasClean: true })
  })

  it('closes with the code of the client, and disconnects the socket', async () => {
    const { transport, fake } = await opened()
    const closed = new Promise<CloseInfo>(resolve => transport.onClose(resolve))
    transport.close(4001, 'unauthorized')
    expect(await closed).toEqual({ code: 4001, reason: 'unauthorized', wasClean: true })
    expect(fake.state.disconnects).toBe(1)
    expect(transport.isOpen).toBe(false)
    // A frame after the close does not reach a listener.
    const got: ServerMessage[] = []
    transport.onMessage(message => got.push(message))
    fake.fire('dovetail', '{"type":"pong","ref":"p1"}')
    expect(got).toEqual([])
  })

  it('rejects the open in progress on a close', async () => {
    const fake = fakeManager()
    const transport = new SocketIoTransport({ manager: fake.manager })
    const opening = transport.open()
    transport.close()
    await expect(opening).rejects.toThrow(/closed while it opened/)
    expect(fake.state.disconnects).toBe(1)
    // A late `connect` does not open the transport.
    fake.fire('connect')
    expect(transport.isOpen).toBe(false)
  })

  it('stops a listener with the function that onMessage gives', async () => {
    const { transport, fake } = await opened()
    const got: ServerMessage[] = []
    const stop = transport.onMessage(message => got.push(message))
    stop()
    fake.fire('dovetail', '{"type":"pong","ref":"p1"}')
    expect(got).toEqual([])
  })
})
