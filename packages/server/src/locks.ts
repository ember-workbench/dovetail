// Record locks: one user edits a record at a time. A lock is a `record-lock` resource in the
// store feed, so the members of the lock room see who edits the record on each transport. A
// client asks for the lock with an HTTP request (`fetch`). A lock ends by itself when its holder
// does not renew it, so a closed tab does not keep a record locked.
import { LOCK_ACTIONS, LOCK_TYPE, lockId, lockRoom } from '@dovetail-ts/protocol'
import type { JsonApiDocument, LockResource, ResourceIdentifier } from '@dovetail-ts/protocol'
import { actionEndpoint, answer, refuse, targetOf, targetOfRoom } from './action-endpoint'
import { MODULE_CLOCK, userName } from './module-tools'
import type { RoomAction, ServerClock, SnapshotProvider, User } from './options'
import { inSpan, traceparentOf } from './trace'
import type { OtelApi } from './trace'

/** The part of a Dovetail server that the locks use. */
export interface LockServer<U extends User = User> {
  publish(room: string, document: JsonApiDocument): string
  remove(room: string, ref: ResourceIdentifier): string
  snapshot(provider: SnapshotProvider<U>): () => void
  authenticate(token: string | undefined): Promise<U | null>
  allows(user: U | null, room: string, action: RoomAction): Promise<boolean>
}

/**
 * Keeps the locks. With more than one process, give each process a store that the processes
 * share, and make `take` atomic. Each method can give a promise.
 */
export interface LockStore {
  /**
   * Stores `lock` when the record has no lock, when the time of its lock ended, when the holder
   * is the same, or when `force` is true. For the same holder, the stored lock keeps the
   * `acquiredAt` of the old one. Gives the lock that the record has after the call.
   */
  take(lock: LockResource, now: number, force: boolean): LockResource | Promise<LockResource>
  /** The lock of a record, or undefined when it has none or its time ended. */
  get(id: string, now: number): LockResource | undefined | Promise<LockResource | undefined>
  /** Removes the lock when `holder` has it. True when it removed one. */
  drop(id: string, holder: string, now: number): boolean | Promise<boolean>
}

const live = (lock: LockResource | undefined, now: number) =>
  lock && Date.parse(lock.attributes.expiresAt) > now ? lock : undefined

/** The locks in the memory of one process. For one process, and for tests. */
export class MemoryLockStore implements LockStore {
  readonly #locks = new Map<string, LockResource>()

  take(lock: LockResource, now: number, force: boolean): LockResource {
    const held = live(this.#locks.get(lock.id), now)
    const holder = lock.relationships.holder.data.id
    if (held && held.relationships.holder.data.id !== holder && !force) return held
    const stored =
      held?.relationships.holder.data.id === holder
        ? { ...lock, attributes: { ...lock.attributes, acquiredAt: held.attributes.acquiredAt } }
        : lock
    this.#locks.set(lock.id, stored)
    return stored
  }

  get(id: string, now: number): LockResource | undefined {
    const held = live(this.#locks.get(id), now)
    if (!held) this.#locks.delete(id)
    return held
  }

  drop(id: string, holder: string, now: number): boolean {
    const held = this.get(id, now)
    if (held?.relationships.holder.data.id !== holder) return false
    this.#locks.delete(id)
    return true
  }
}

export interface RecordLocksOptions<U extends User = User> {
  store?: LockStore
  clock?: Pick<ServerClock, 'now'>
  /** The time in ms that a lock lasts with no renew. Default 30000. */
  ttl?: number
  /**
   * True when `user` can take the lock from its holder with the `take-over` action of the HTTP
   * endpoint. Default: no user can.
   */
  canTakeOver?(user: U, lock: LockResource | null): boolean | Promise<boolean>
  /** The name of a holder, for a person. Default: the `name` of the user, when it is a string. */
  holderName?(user: U): string | null
  /** `import * as otel from '@opentelemetry/api'`: a span for each action, and the trace on the lock. */
  otel?: OtelApi
}

/** The result of `acquire` and `takeOver`: the lock of the user, or the lock of another user. */
export type LockResult = { ok: true; lock: LockResource } | { ok: false; lock: LockResource }

export interface RecordLocks<U extends User = User> {
  /** Takes the lock of a record for `user`, or renews it. */
  acquire(target: ResourceIdentifier, user: U): Promise<LockResult>
  /** Gives the lock back. False when `user` does not have it. */
  release(target: ResourceIdentifier, user: U): Promise<boolean>
  /** Takes the lock for `user`, also from another holder. It does not ask `canTakeOver`. */
  takeOver(target: ResourceIdentifier, user: U): Promise<LockResult>
  /** The lock of a record now, or null. */
  get(target: ResourceIdentifier): Promise<LockResource | null>
  /** True when `user` has the lock of the record. Check it before you write the record. */
  heldBy(target: ResourceIdentifier, user: U): Promise<boolean>
  /**
   * The HTTP endpoint: `POST` with `{ "action": "acquire" | "release" | "take-over", "target":
   * { "type", "id" } }` and `Authorization: Bearer <token>`. Mount it in your HTTP server.
   */
  fetch(request: Request): Promise<Response>
  /** Removes the snapshot provider. */
  stop(): void
}

const MAX_BODY = 4096

const locked = (lock: LockResource | null) =>
  answer(409, {
    errors: [{ status: '409', code: 'locked', title: 'Another user has the lock' }],
    meta: { lock },
  })

/**
 * Record locks on a Dovetail server.
 *
 *     const locks = recordLocks(server)
 *     app.post('/dovetail/locks', c => locks.fetch(c.req.raw))
 *     // In the route that saves a note:
 *     if (!(await locks.heldBy({ type: 'note', id }, user))) return c.json(..., 423)
 */
export function recordLocks<U extends User = User>(
  server: LockServer<U>,
  options: RecordLocksOptions<U> = {},
): RecordLocks<U> {
  const {
    store = new MemoryLockStore(),
    clock = MODULE_CLOCK,
    ttl = 30_000,
    holderName: nameOf = userName,
    otel,
  } = options

  /** The lock as it goes out: `ttl` is the time that is left now. */
  const sent = (lock: LockResource, now: number): LockResource => ({
    ...lock,
    attributes: {
      ...lock.attributes,
      ttl: Math.max(0, Date.parse(lock.attributes.expiresAt) - now),
    },
  })

  const stopSnapshot = server.snapshot(async room => {
    const target = targetOfRoom('lock', room)
    if (!target) return null
    const now = clock.now()
    const lock = await store.get(lockId(target), now)
    return lock ? [{ data: sent(lock, now) }] : null
  })

  /** Runs an action in a span. The action gives its result and the outcome for the span. */
  function traced<T>(
    action: string,
    id: string,
    run: () => Promise<[result: T, outcome: string]>,
  ): Promise<T> {
    const attributes = { 'dovetail.lock.id': id }
    return inSpan(otel, { name: `lock ${action}`, attributes }, async span => {
      const [result, outcome] = await run()
      span.setAttribute('dovetail.lock.outcome', outcome)
      return result
    })
  }

  function take(action: string, target: ResourceIdentifier, user: U, force: boolean) {
    const id = lockId(target)
    return traced<LockResult>(action, id, async () => {
      const now = clock.now()
      const before = force ? await store.get(id, now) : undefined
      const wanted: LockResource = {
        type: LOCK_TYPE,
        id,
        attributes: {
          acquiredAt: new Date(now).toISOString(),
          expiresAt: new Date(now + ttl).toISOString(),
          ttl,
          holderName: nameOf(user),
          traceparent: traceparentOf(otel),
        },
        relationships: {
          holder: { data: { type: 'user', id: user.id } },
          target: { data: { type: target.type, id: target.id } },
        },
      }
      const lock = sent(await store.take(wanted, now, force), now)
      if (lock.relationships.holder.data.id !== user.id) return [{ ok: false, lock }, 'locked']
      server.publish(lockRoom(target), { data: lock })
      if (before && before.relationships.holder.data.id !== user.id)
        return [{ ok: true, lock }, 'taken']
      const renewed = lock.attributes.acquiredAt !== wanted.attributes.acquiredAt
      return [{ ok: true, lock }, renewed ? 'renewed' : 'acquired']
    })
  }

  async function answerRelease(target: ResourceIdentifier, user: U): Promise<Response> {
    if (await locks.release(target, user)) return answer(200, { data: null })
    const held = await locks.get(target)
    return held ? locked(held) : answer(200, { data: null })
  }

  const mayTakeOver = async (target: ResourceIdentifier, user: U) =>
    (await options.canTakeOver?.(user, await locks.get(target))) === true

  const locks: RecordLocks<U> = {
    acquire: (target, user) => take('acquire', target, user, false),
    takeOver: (target, user) => take('take-over', target, user, true),

    release(target, user) {
      const id = lockId(target)
      return traced('release', id, async () => {
        const dropped = await store.drop(id, user.id, clock.now())
        if (dropped) server.remove(lockRoom(target), { type: LOCK_TYPE, id })
        return [dropped, dropped ? 'released' : 'not-held']
      })
    },

    async get(target) {
      const now = clock.now()
      const lock = await store.get(lockId(target), now)
      return lock ? sent(lock, now) : null
    },

    async heldBy(target, user) {
      const lock = await store.get(lockId(target), clock.now())
      return lock?.relationships.holder.data.id === user.id
    },

    fetch: actionEndpoint(
      server,
      { actions: LOCK_ACTIONS, most: MAX_BODY },
      async ({ user, action, fields }) => {
        const target = targetOf(fields['target'])
        if (!target) return refuse(400)
        if (!(await server.allows(user, lockRoom(target), 'write'))) return refuse(403)
        if (action === 'release') return answerRelease(target, user)
        if (action === 'take-over' && !(await mayTakeOver(target, user))) return refuse(403)
        const result = await (action === 'acquire' ? locks.acquire : locks.takeOver)(target, user)
        return result.ok ? answer(200, { data: result.lock }) : locked(result.lock)
      },
    ),

    stop: stopSnapshot,
  }
  return locks
}
