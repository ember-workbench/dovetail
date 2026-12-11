// The lock of one record, with tracked state, and the people in a field. A server keeps the
// locks (`recordLocks` of `@dovetail-ts/server`, or the keeper of the Rails or Django server),
// and sends each one as a `record-lock` resource in the store feed. This reads the feed of the
// lock room, and asks for the lock with HTTP requests.
import { tracked } from '@glimmer/tracking'
import type { Connection, PresenceState, PresenceUser, Timers } from '@dovetail-ts/core'
import { LOCK_TYPE, isLock, lockId, lockRoom } from '@dovetail-ts/protocol'
import type { LockAction, LockResource, ResourceIdentifier } from '@dovetail-ts/protocol'

export interface LiveLockOptions {
  /** The URL of the lock endpoint of the server, as `/dovetail/locks`. */
  url: string
  /** The id of the local user. */
  userId: string
  /** Sends the HTTP requests. The default is the global `fetch`. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>
  /** The token of the user. It goes in `Authorization: Bearer <token>`. */
  getToken?: () => string | undefined | Promise<string | undefined>
  /** The timers of the renew. The default is the global scope. */
  clock?: Timers
}

/** `free` (no user has the lock), `mine` (the local user has it) or `theirs`. */
export type LockState = 'free' | 'mine' | 'theirs'

/** The time in ms that a lock stays after its end, so a late renew does not make it flicker. */
const GRACE = 2000

/** The lock of one record, live. `dovetail.recordLock(owner, target)` of the service makes one. */
export class LiveLock {
  /** The lock of the record now, or null when no user has it. */
  @tracked lock: LockResource | null = null
  /** The message of the last request that failed, or null. */
  @tracked error: string | null = null
  /** True while a request is in progress. */
  @tracked pending = false
  /**
   * The name of the user that took the lock from the local user (an empty string when the
   * server has no name), or null. It is null again when the local user has the lock again.
   */
  @tracked lostTo: string | null = null

  readonly target: ResourceIdentifier
  readonly #options: LiveLockOptions
  readonly #clock: Timers
  readonly #id: string
  #stops: (() => void)[] = []
  #renew: unknown
  #end: unknown
  #destroyed = false

  constructor(connection: Connection, target: ResourceIdentifier, options: LiveLockOptions) {
    this.target = { type: target.type, id: target.id }
    this.#options = options
    this.#clock = options.clock ?? globalThis
    this.#id = lockId(target)
    const room = lockRoom(target)
    this.#stops.push(
      connection.onFeed(room, message => {
        for (const op of message.ops) {
          if (op.op === 'delete') {
            if (op.ref.type === LOCK_TYPE && op.ref.id === this.#id) this.#set(null)
            continue
          }
          const data = op.document.data
          for (const resource of Array.isArray(data) ? data : data ? [data] : [])
            if (isLock(resource) && resource.id === this.#id) this.#set(resource)
        }
      }),
      connection.retain(room),
    )
  }

  get state(): LockState {
    if (!this.lock) return 'free'
    return this.isMine ? 'mine' : 'theirs'
  }

  /** True when the local user has the lock. */
  get isMine(): boolean {
    return this.lock?.relationships.holder.data.id === this.#options.userId
  }

  /** The name of the holder. Null when no user has the lock, or the server has no name. */
  get holderName(): string | null {
    return this.lock?.attributes.holderName ?? null
  }

  /** Takes the lock for the local user. False when another user has it, or the request failed. */
  acquire = (): Promise<boolean> => this.#take('acquire')

  /** Takes the lock from its holder. The server must allow it (`canTakeOver`). */
  takeOver = (): Promise<boolean> => this.#take('take-over')

  /** Gives the lock back. */
  release = async (): Promise<void> => {
    this.#clock.clearTimeout(this.#renew)
    const mine = this.isMine
    await this.#run(() => this.#request('release'))
    if (mine && this.isMine) this.#set(null)
  }

  /** Gives the lock back when the local user has it, stops the timers and leaves the room. */
  destroy(): void {
    if (this.#destroyed) return
    this.#destroyed = true
    this.#clock.clearTimeout(this.#renew)
    this.#clock.clearTimeout(this.#end)
    // `keepalive` lets the request end after the page closes.
    if (this.isMine) void this.#request('release', true).catch(() => undefined)
    for (const stop of this.#stops.splice(0)) stop()
  }

  async #take(action: LockAction): Promise<boolean> {
    const result = await this.#run(() => this.#request(action))
    if (!result) return false
    if (result.lock) this.#set(result.lock)
    return result.ok
  }

  /** Runs a request with `pending` and `error`. Gives undefined when the request failed. */
  async #run<T>(request: () => Promise<T>): Promise<T | undefined> {
    this.pending = true
    try {
      const result = await request()
      this.error = null
      return result
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error)
      return undefined
    } finally {
      this.pending = false
    }
  }

  async #request(
    action: LockAction,
    keepalive = false,
  ): Promise<{ ok: boolean; lock: LockResource | null }> {
    const token = await this.#options.getToken?.()
    const fetch = this.#options.fetch ?? globalThis.fetch.bind(globalThis)
    const response = await fetch(this.#options.url, {
      method: 'POST',
      keepalive,
      headers: {
        accept: 'application/vnd.api+json',
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ action, target: this.target }),
    })
    if (response.status !== 200 && response.status !== 409)
      throw new Error(`The server answered ${response.status}.`)
    const body = (await response.json()) as {
      data?: LockResource | null
      meta?: { lock?: LockResource | null }
    }
    const lock = (response.status === 200 ? body.data : body.meta?.lock) ?? null
    return { ok: response.status === 200, lock: lock && isLock(lock) ? lock : null }
  }

  #set(lock: LockResource | null): void {
    if (this.#destroyed) return
    const was = this.isMine
    this.lock = lock
    this.#clock.clearTimeout(this.#renew)
    this.#clock.clearTimeout(this.#end)
    if (!lock) return
    if (this.isMine) this.lostTo = null
    else if (was) this.lostTo = lock.attributes.holderName ?? ''
    const ttl = Math.max(0, lock.attributes.ttl)
    // The server sends no message when the time of a lock ends, so the client ends it.
    this.#end = this.#clock.setTimeout(() => this.#set(null), ttl + GRACE)
    if (this.isMine) this.#renew = this.#clock.setTimeout(() => void this.#again(), ttl / 3)
  }

  /** Renews the lock. After a request that failed, it tries again until the lock ends. */
  async #again(): Promise<void> {
    if (this.#destroyed || !this.isMine) return
    const ttl = this.lock?.attributes.ttl ?? 0
    try {
      const result = await this.#request('acquire')
      if (result.lock) this.#set(result.lock)
    } catch {
      if (!this.#destroyed && this.isMine)
        this.#renew = this.#clock.setTimeout(() => void this.#again(), ttl / 3)
    }
  }
}

/**
 * The other users that are in a field: the peers whose presence has `field` (as
 * `presence.set({ field: 'title' })` sets it). A user with more than one client is there one
 * time, and the local user is never there.
 */
export function fieldPeople(state: PresenceState, field: string): PresenceUser[] {
  const users = new Map<string, PresenceUser>()
  for (const peer of state.peers) {
    if (peer.extra['field'] !== field || peer.user.id === state.self.user.id) continue
    if (!users.has(peer.user.id)) users.set(peer.user.id, peer.user)
  }
  return [...users.values()]
}
