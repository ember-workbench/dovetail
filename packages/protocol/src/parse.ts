// parseMessage: the trust boundary of the protocol. Each server and each transport calls it on
// every message that arrives, before the message goes anywhere else.
import { CLIENT_TYPES, ERROR_CODES, SERVER_TYPES } from './messages'
import type { ClientMessage, Message, ServerMessage } from './messages'
import { checkNotification, isUserRoom, NOTIFICATION_TYPE } from './notifications'

/** The limits that parseMessage applies. */
export interface Limits {
  /** The maximum size of a message as text, in UTF-8 bytes. */
  maxMessageBytes: number
  /** The maximum length of a name: a room, a request id, a document, a cursor, a type or an id. */
  maxNameLength: number
  /** The maximum number of ops in one feed message. */
  maxOps: number
  /** The maximum depth of nested JSON objects and arrays. */
  maxDepth: number
}

export const DEFAULT_LIMITS: Limits = Object.freeze({
  maxMessageBytes: 1024 * 1024,
  maxNameLength: 256,
  maxOps: 1000,
  maxDepth: 32,
})

export interface ParseOptions {
  /** The side that sent the message. A message type of the other side is invalid. */
  from?: 'client' | 'server'
  limits?: Partial<Limits>
}

export interface ParseError {
  code: 'invalid-message' | 'too-large'
  /** The path of the wrong field, as `ops[0].document.data.type`. Empty for the message itself. */
  path: string
  message: string
}

export type ParseResult<T> = { ok: true; message: T } | { ok: false; error: ParseError }

class Failure extends Error {
  constructor(
    readonly code: ParseError['code'],
    readonly path: string,
    message: string,
  ) {
    super(message)
  }
}

const join = (path: string, key: string | number) =>
  typeof key === 'number' ? `${path}[${key}]` : path ? `${path}.${key}` : key

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

const isRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value) as unknown
  return proto === Object.prototype || proto === null
}

/** The checks of one message, with the limits and the path of each field. */
class Checker {
  /** True in a client write to a per-user room: a notification can be partial there. */
  partialNotifications = false

  constructor(readonly limits: Limits) {}

  fail(path: string, message: string, code: ParseError['code'] = 'invalid-message'): never {
    throw new Failure(code, path, message)
  }

  object(value: unknown, path: string): Record<string, unknown> {
    if (!isRecord(value)) this.fail(path, 'must be an object')
    return value
  }

  string(value: unknown, path: string): string {
    if (typeof value !== 'string') this.fail(path, 'must be a string')
    return value
  }

  /** A name: a non-empty string within `maxNameLength`. */
  name(value: unknown, path: string): string {
    const text = this.string(value, path)
    if (text.length === 0) this.fail(path, 'must not be empty')
    if (text.length > this.limits.maxNameLength) {
      this.fail(path, `is longer than ${this.limits.maxNameLength}`, 'too-large')
    }
    return text
  }

  optionalName(record: Record<string, unknown>, key: string, path: string): void {
    if (record[key] !== undefined) this.name(record[key], join(path, key))
  }

  base64(value: unknown, path: string): void {
    if (!BASE64.test(this.string(value, path))) this.fail(path, 'must be base64')
  }

  integer(value: unknown, path: string): number {
    if (typeof value !== 'number' || !Number.isInteger(value)) this.fail(path, 'must be an integer')
    return value
  }

  array(value: unknown, path: string): unknown[] {
    if (!Array.isArray(value)) this.fail(path, 'must be an array')
    return value
  }

  /** Any JSON value, within `maxDepth`. A cycle is deeper than any limit. */
  json(value: unknown, path: string, depth = 0): void {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return
    if (typeof value === 'number') this.finite(value, path)
    else this.nested(value, path, depth)
  }

  private finite(value: number, path: string): void {
    if (!Number.isFinite(value)) this.fail(path, 'must be a finite number')
  }

  /** The items of an array or the fields of an object, at `depth`. */
  private nested(value: unknown, path: string, depth: number): void {
    if (depth >= this.limits.maxDepth) {
      this.fail(path, `is nested deeper than ${this.limits.maxDepth}`, 'too-large')
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => this.json(item, join(path, index), depth + 1))
      return
    }
    if (!isRecord(value)) this.fail(path, 'must be a JSON value')
    for (const [key, item] of Object.entries(value)) this.json(item, join(path, key), depth + 1)
  }

  jsonObject(value: unknown, path: string): void {
    this.object(value, path)
    this.json(value, path)
  }

  optionalJsonObject(record: Record<string, unknown>, key: string, path: string): void {
    if (record[key] !== undefined) this.jsonObject(record[key], join(path, key))
  }

  identifier(value: unknown, path: string): void {
    const ref = this.object(value, path)
    this.name(ref['type'], join(path, 'type'))
    this.name(ref['id'], join(path, 'id'))
  }

  resource(value: unknown, path: string): void {
    const resource = this.object(value, path)
    const type = this.name(resource['type'], join(path, 'type'))
    this.name(resource['id'], join(path, 'id'))
    this.optionalJsonObject(resource, 'attributes', path)
    if (resource['relationships'] !== undefined) {
      const relationships = this.object(resource['relationships'], join(path, 'relationships'))
      for (const [name, relationship] of Object.entries(relationships)) {
        const at = join(join(path, 'relationships'), name)
        const data = this.object(relationship, at)['data']
        if (Array.isArray(data))
          data.forEach((ref, i) => this.identifier(ref, join(join(at, 'data'), i)))
        else if (data !== null) this.identifier(data, join(at, 'data'))
        this.json(relationship, at)
      }
    }
    this.optionalJsonObject(resource, 'links', path)
    this.optionalJsonObject(resource, 'meta', path)
    if (type === NOTIFICATION_TYPE)
      checkNotification(this, resource, path, this.partialNotifications)
  }

  document(value: unknown, path: string): void {
    const document = this.object(value, path)
    if (!('data' in document)) this.fail(join(path, 'data'), 'is required')
    const data = document['data']
    if (Array.isArray(data))
      data.forEach((item, i) => this.resource(item, join(join(path, 'data'), i)))
    else if (data !== null) this.resource(data, join(path, 'data'))
    if (document['included'] !== undefined) {
      const included = this.array(document['included'], join(path, 'included'))
      included.forEach((item, i) => this.resource(item, join(join(path, 'included'), i)))
    }
    this.optionalJsonObject(document, 'meta', path)
  }

  storeOp(value: unknown, path: string): void {
    const op = this.object(value, path)
    if (op['op'] === 'upsert') this.document(op['document'], join(path, 'document'))
    else if (op['op'] === 'delete') this.identifier(op['ref'], join(path, 'ref'))
    else this.fail(join(path, 'op'), "must be 'upsert' or 'delete'")
  }

  apiError(value: unknown, path: string): void {
    const error = this.object(value, path)
    for (const key of ['id', 'status', 'code', 'title', 'detail']) {
      if (error[key] !== undefined) this.string(error[key], join(path, key))
    }
    if (error['source'] !== undefined) {
      const source = this.object(error['source'], join(path, 'source'))
      for (const [key, item] of Object.entries(source))
        this.string(item, join(join(path, 'source'), key))
    }
    this.optionalJsonObject(error, 'meta', path)
  }
}

/** The checks of each message type, after `type`. */
const BODIES: Record<string, (c: Checker, m: Record<string, unknown>) => void> = {
  hello(c, m) {
    c.array(m['versions'], 'versions').forEach((v, i) => c.integer(v, join('versions', i)))
    if (m['token'] !== undefined) c.string(m['token'], 'token')
    if (m['client'] !== undefined) {
      const client = c.object(m['client'], 'client')
      c.name(client['name'], 'client.name')
      c.name(client['version'], 'client.version')
    }
  },
  join(c, m) {
    c.name(m['id'], 'id')
    c.name(m['room'], 'room')
    c.optionalName(m, 'since', '')
  },
  leave(c, m) {
    c.name(m['id'], 'id')
    c.name(m['room'], 'room')
  },
  write(c, m) {
    c.name(m['id'], 'id')
    c.partialNotifications = isUserRoom(c.name(m['room'], 'room'))
    c.storeOp(m['op'], 'op')
  },
  ping(c, m) {
    c.name(m['id'], 'id')
  },
  'doc-update'(c, m) {
    c.name(m['room'], 'room')
    c.name(m['doc'], 'doc')
    c.base64(m['update'], 'update')
    c.optionalName(m, 'origin', '')
  },
  'doc-sync'(c, m) {
    c.name(m['room'], 'room')
    c.name(m['doc'], 'doc')
    if (m['step'] === 1) c.base64(m['stateVector'], 'stateVector')
    else if (m['step'] === 2) c.base64(m['update'], 'update')
    else c.fail('step', 'must be 1 or 2')
  },
  awareness(c, m) {
    c.name(m['room'], 'room')
    c.optionalName(m, 'clientId', '')
    if (m['state'] !== null) c.jsonObject(m['state'], 'state')
  },
  signal(c, m) {
    c.name(m['room'], 'room')
    c.optionalName(m, 'id', '')
    c.optionalName(m, 'to', '')
    c.optionalName(m, 'from', '')
    if (m['user'] !== undefined) c.name(c.object(m['user'], 'user')['id'], 'user.id')
    c.jsonObject(m['data'], 'data')
  },
  welcome(c, m) {
    c.integer(m['version'], 'version')
    c.name(m['session'], 'session')
    if (m['user'] !== undefined) c.name(c.object(m['user'], 'user')['id'], 'user.id')
    if (m['iceServers'] !== undefined) {
      const servers = c.array(m['iceServers'], 'iceServers')
      servers.forEach((item, i) => {
        const path = join('iceServers', i)
        const server = c.object(item, path)
        const urls = server['urls']
        if (Array.isArray(urls))
          urls.forEach((url, j) => c.string(url, join(join(path, 'urls'), j)))
        else c.string(urls, join(path, 'urls'))
        for (const key of ['username', 'credential'])
          if (server[key] !== undefined) c.string(server[key], join(path, key))
      })
    }
  },
  ack(c, m) {
    c.name(m['ref'], 'ref')
    c.optionalName(m, 'cursor', '')
    if (m['reset'] !== undefined && typeof m['reset'] !== 'boolean')
      c.fail('reset', 'must be a boolean')
    if (m['document'] !== undefined) c.document(m['document'], 'document')
  },
  reject(c, m) {
    c.name(m['ref'], 'ref')
    const status = c.integer(m['status'], 'status')
    if (status < 400 || status > 499) c.fail('status', 'must be a 4xx status')
    c.array(m['errors'], 'errors').forEach((e, i) => c.apiError(e, join('errors', i)))
  },
  error(c, m) {
    for (const key of ['ref', 'room', 'doc']) c.optionalName(m, key, '')
    if (!(ERROR_CODES as readonly unknown[]).includes(m['code']))
      c.fail('code', 'is not a known code')
    c.string(m['message'], 'message')
  },
  feed(c, m) {
    c.name(m['room'], 'room')
    c.name(m['cursor'], 'cursor')
    const ops = c.array(m['ops'], 'ops')
    if (ops.length > c.limits.maxOps)
      c.fail('ops', `has more than ${c.limits.maxOps} ops`, 'too-large')
    ops.forEach((op, i) => c.storeOp(op, join('ops', i)))
  },
  pong(c, m) {
    c.name(m['ref'], 'ref')
  },
}

const encoder = new TextEncoder()

/** The value of a frame from the wire. */
function decode(c: Checker, text: string): unknown {
  const { maxMessageBytes } = c.limits
  if (encoder.encode(text).length > maxMessageBytes) {
    c.fail('', `is larger than ${maxMessageBytes} bytes`, 'too-large')
  }
  try {
    return JSON.parse(text)
  } catch {
    return c.fail('', 'is not JSON')
  }
}

/** The message types that the side `from` sends. All the types without it. */
function typesOf(from: ParseOptions['from']): readonly unknown[] {
  if (from === 'client') return CLIENT_TYPES
  if (from === 'server') return SERVER_TYPES
  return Object.keys(BODIES)
}

/** Checks the type of a message, and then the fields of that type. */
function checkMessage(c: Checker, value: unknown, from: ParseOptions['from']): void {
  const message = c.object(value, '')
  const type = message['type']
  const body = typeof type === 'string' && typesOf(from).includes(type) ? BODIES[type] : undefined
  if (body === undefined) c.fail('type', `is not a ${from ?? 'known'} message type`)
  body(c, message)
}

function errorOf({ code, path, message }: Failure): ParseError {
  return { code, path, message: `${path === '' ? 'the message' : path} ${message}` }
}

/**
 * Checks that `input` is a valid protocol message, as text (a frame from the wire) or as a
 * value. It never throws. A server answers a failure with an `error` message of the same code.
 */
export function parseMessage(
  input: unknown,
  options: ParseOptions & { from: 'client' },
): ParseResult<ClientMessage>
export function parseMessage(
  input: unknown,
  options: ParseOptions & { from: 'server' },
): ParseResult<ServerMessage>
export function parseMessage(input: unknown, options?: ParseOptions): ParseResult<Message>
export function parseMessage(input: unknown, options: ParseOptions = {}): ParseResult<Message> {
  const checker: Checker = new Checker({ ...DEFAULT_LIMITS, ...options.limits })
  try {
    const value = typeof input === 'string' ? decode(checker, input) : input
    checkMessage(checker, value, options.from)
    // Each field of the message passed its check above.
    return { ok: true, message: value as Message }
  } catch (error) {
    if (error instanceof Failure) return { ok: false, error: errorOf(error) }
    throw error
  }
}

export type { Checker }
