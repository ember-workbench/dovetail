// The TURN REST credentials of `turnCredentials` (ADR 0033, the addendum).
import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { turnCredentials } from '../src/index.ts'

describe('turnCredentials', () => {
  it('makes the user name <expiry>:<user> and the base64 HMAC-SHA1 credential', async () => {
    const server = await turnCredentials({
      secret: 'shared-secret',
      urls: ['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349'],
      user: 'u1',
      ttlSeconds: 600,
      now: () => 1_765_450_000_500,
    })
    const username = '1765450600:u1'
    expect(server).toEqual({
      urls: ['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349'],
      username,
      credential: createHmac('sha1', 'shared-secret').update(username).digest('base64'),
    })
  })

  it('has a default lifetime of one day', async () => {
    const server = await turnCredentials({
      secret: 's',
      urls: 'turn:t.example.com',
      user: 'u2',
      now: () => 0,
    })
    expect(server.username).toBe('86400:u2')
  })

  it('uses only the expiry as the user name when there is no user', async () => {
    const server = await turnCredentials({ secret: 's', urls: 'turn:t.example.com', now: () => 0 })
    expect(server.username).toBe('86400')
  })

  it('refuses an empty secret, a user with a colon and a lifetime that is not positive', async () => {
    await expect(turnCredentials({ secret: '', urls: 'turn:t' })).rejects.toThrow(/secret/)
    await expect(turnCredentials({ secret: 's', urls: 'turn:t', user: 'a:b' })).rejects.toThrow(
      /colon/,
    )
    await expect(turnCredentials({ secret: 's', urls: 'turn:t', ttlSeconds: 0 })).rejects.toThrow(
      /ttlSeconds/,
    )
  })
})
