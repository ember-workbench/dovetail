// Time-limited TURN credentials in the format of the TURN REST API, for the `iceServers` hook
// (ADR 0033). coturn reads this format with `use-auth-secret` and `static-auth-secret`. The code
// uses Web Crypto, so it runs in Node and in a browser, with no dependency.
import { toBase64 } from '@dovetail-ts/protocol'
import type { IceServer } from '@dovetail-ts/protocol'

export interface TurnCredentialOptions {
  /** The secret that the TURN server shares with the app (`static-auth-secret` of coturn). */
  secret: string
  /** The `turn:` and `turns:` URLs of the TURN server. Dovetail has no default. */
  urls: string | string[]
  /** The id of the user, after the expiry in the user name. It must not have a colon. */
  user?: string
  /** The lifetime of the credentials in seconds. It must be longer than a call. Default 86 400. */
  ttlSeconds?: number
  /** The time in ms. Default `Date.now`. */
  now?: () => number
}

/**
 * Makes one ICE server with time-limited TURN credentials. The user name is
 * `<expiry>:<user>` (the expiry in Unix seconds), and the credential is the base64 of the
 * HMAC-SHA1 of the user name, with the shared secret as the key.
 */
export async function turnCredentials(options: TurnCredentialOptions): Promise<IceServer> {
  const { secret, urls, user, ttlSeconds = 86_400, now = Date.now } = options
  if (secret === '') throw new Error('dovetail: turnCredentials needs a secret')
  if (user?.includes(':')) throw new Error('dovetail: a TURN user id must not have a colon')
  if (!(ttlSeconds > 0)) throw new Error('dovetail: ttlSeconds must be more than 0')
  const expiry = Math.floor(now() / 1000) + Math.floor(ttlSeconds)
  const username = user === undefined ? String(expiry) : `${expiry}:${user}`
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(username))
  return { urls, username, credential: toBase64(new Uint8Array(signature)) }
}
