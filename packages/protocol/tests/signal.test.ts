// The `signal` frame and `welcome.iceServers` (protocol version 2, ADR 0033).
import { describe, expect, it } from 'vitest'
import { CLIENT_TYPES, SERVER_TYPES, SUPPORTED_VERSIONS, parseMessage } from '../src/index.ts'
import type { ClientMessage, ServerMessage } from '../src/index.ts'

describe('the signal frame', () => {
  it('is a type of both sides', () => {
    expect(CLIENT_TYPES).toContain('signal')
    expect(SERVER_TYPES).toContain('signal')
  })

  it('accepts a client signal with an id, a room, a target and data', () => {
    const message: ClientMessage = {
      type: 'signal',
      id: 'g1',
      room: 'meet:42',
      to: 's-3c1f',
      data: { description: { type: 'offer', sdp: 'v=0' } },
    }
    expect(parseMessage(JSON.stringify(message), { from: 'client' })).toEqual({
      ok: true,
      message,
    })
  })

  it('accepts a server signal with a sender and a user', () => {
    const message: ServerMessage = {
      type: 'signal',
      room: 'meet:42',
      from: 's-81f2',
      user: { id: 'u1' },
      data: { candidate: null },
    }
    expect(parseMessage(message, { from: 'server' })).toEqual({ ok: true, message })
  })

  it('refuses data that is not a JSON object', () => {
    for (const data of [undefined, null, 'offer', [1], 3]) {
      const result = parseMessage(
        { type: 'signal', id: 'g1', room: 'r', to: 's', data },
        { from: 'client' },
      )
      expect(result).toMatchObject({ ok: false, error: { code: 'invalid-message', path: 'data' } })
    }
  })

  it('checks the room, the id, the target, the sender and the user as names', () => {
    const base = { type: 'signal', id: 'g1', room: 'r', to: 's', from: 's2', data: {} }
    for (const [field, value, path] of [
      ['room', '', 'room'],
      ['id', 7, 'id'],
      ['to', '', 'to'],
      ['from', 'x'.repeat(300), 'from'],
      ['user', { id: '' }, 'user.id'],
    ] as const) {
      const result = parseMessage({ ...base, [field]: value })
      expect(result, field).toMatchObject({ ok: false, error: { path } })
    }
  })

  it('applies the depth limit to data', () => {
    let data: Record<string, unknown> = {}
    for (let i = 0; i < 40; i++) data = { d: data }
    const result = parseMessage({ type: 'signal', id: 'g', room: 'r', to: 's', data })
    expect(result).toMatchObject({ ok: false, error: { code: 'too-large' } })
  })
})

describe('welcome.iceServers', () => {
  it('accepts a list of ICE servers', () => {
    const message: ServerMessage = {
      type: 'welcome',
      version: 2,
      session: 's1',
      iceServers: [
        { urls: ['turn:turn.example.com:3478'], username: '1765450000:u1', credential: 'c' },
        { urls: 'stun:stun.example.com' },
      ],
    }
    expect(parseMessage(message, { from: 'server' })).toEqual({ ok: true, message })
  })

  it('refuses an ICE server with no urls or with a value that is not a string', () => {
    for (const [server, path] of [
      [{}, 'iceServers[0].urls'],
      [{ urls: [3] }, 'iceServers[0].urls[0]'],
      [{ urls: 'turn:x', username: 3 }, 'iceServers[0].username'],
      [{ urls: 'turn:x', credential: {} }, 'iceServers[0].credential'],
    ] as const) {
      const result = parseMessage({
        type: 'welcome',
        version: 2,
        session: 's',
        iceServers: [server],
      })
      expect(result).toMatchObject({ ok: false, error: { path } })
    }
  })
})

describe('the versions', () => {
  it('are 1 and 2', () => {
    expect(SUPPORTED_VERSIONS).toEqual([1, 2])
  })
})
