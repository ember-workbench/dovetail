// The Benchdog binding. In the browser, flag changes arrive through a Dovetail room, so the
// Benchdog client needs no `/stream` EventSource. On the server, a Benchdog `ChangeFeed` sends
// each change to that room, and wrappers of the Benchdog stores send notifications for approval
// requests, their decisions and applied scheduled changes. The types here are structural, so a
// host can use them with `@benchdog-ts/core` and `@benchdog-ts/admin-api`.
import type { Connection } from '@dovetail-ts/core'
import type { JsonApiDocument, JsonObject, ResourceIdentifier } from '@dovetail-ts/protocol'

/** The room of the flag changes of one Benchdog environment. */
export function benchdogRoom(environment: string): string {
  return `benchdog:${environment}`
}

/** The part of the Benchdog browser client that the binding uses. */
export interface FlagClientLike {
  refresh(): Promise<void>
}

/**
 * Joins the room of `environment`, and fetches the flags again (`client.refresh()`) for each
 * change in it. After a reconnect, it fetches them again too, because a change can come while
 * the client is offline. Returns a function that stops it and releases the room.
 */
export function liveFlags(
  client: FlagClientLike,
  connection: Connection,
  environment: string,
): () => void {
  const room = benchdogRoom(environment)
  // A failed fetch keeps the last values. The next change or reconnect tries again.
  const refresh = () => void client.refresh().catch(() => undefined)
  let joined = false
  const stopJoin = connection.onJoin(room, () => {
    if (joined) refresh()
    joined = true
  })
  const stopFeed = connection.onFeed(room, refresh)
  const release = connection.retain(room)
  return () => {
    stopJoin()
    stopFeed()
    release()
  }
}

/** The part of the Dovetail server that the binding uses. */
export interface DovetailServerLike {
  publish(room: string, document: JsonApiDocument): unknown
}

/** A Benchdog `ChangeFeed`: `subscribe` and `publish` for each environment. */
export interface ChangeFeedLike {
  subscribe(environment: string, listener: () => void): () => void
  publish(environment: string): Promise<void>
}

/** The record type of the documents that `dovetailChangeFeed` sends. */
export const CHANGE_TYPE = 'benchdog-change'

/**
 * A Benchdog `ChangeFeed` for `createAdminApi({ feed })` and `createBenchdog({ feed })`. Each
 * `publish` calls the listeners of this process and sends a `benchdog-change` document to the
 * room of the environment. The browser clients get it with `liveFlags`.
 */
export function dovetailChangeFeed(server: DovetailServerLike): ChangeFeedLike {
  const listeners = new Map<string, Set<() => void>>()
  return {
    subscribe(environment, listener) {
      const set = listeners.get(environment) ?? new Set()
      set.add(listener)
      listeners.set(environment, set)
      return () => void set.delete(listener)
    },
    async publish(environment) {
      for (const listener of [...(listeners.get(environment) ?? [])]) listener()
      server.publish(benchdogRoom(environment), {
        data: { type: CHANGE_TYPE, id: crypto.randomUUID(), attributes: { environment } },
      })
    },
  }
}

/** The payload of `server.notify(user, payload)` of `@dovetail-ts/server`. */
export interface BenchdogNotification {
  verb: string
  actor: ResourceIdentifier
  target: ResourceIdentifier
  attributes: JsonObject
}

/** Sends one notification, for example `(user, payload) => server.notify(user, payload)`. */
export type Notify = (userId: string, payload: BenchdogNotification) => unknown

/** The fields of a Benchdog `Approval` that the binding reads. */
export interface ApprovalLike {
  id: string
  environment: string
  requestedBy: string
  reason: string
  decidedBy: string | null
  decisionReason?: string
  state: string
}

/** The methods of a Benchdog `ApprovalStore` that the binding wraps. */
export interface ApprovalStoreLike {
  create(approval: ApprovalLike): Promise<void>
  decide(
    environment: string,
    id: string,
    next: { state: string; decidedBy: string | null; decisionReason?: string },
  ): Promise<ApprovalLike | undefined>
}

export interface NotifyApprovalsOptions {
  notify: Notify
  /** The users who can approve a change in `environment`. Benchdog has no list of users. */
  approvers(environment: string): readonly string[] | Promise<readonly string[]>
  /** Gets each error of `notify` and `approvers`. The approval stays. Default `console.error`. */
  onError?(error: unknown): void
}

/** Calls `inner` with the arguments, but `overrides` in place of some methods. */
function wrap<T extends object>(inner: T, overrides: Partial<T>): T {
  return new Proxy(inner, {
    get(target, key) {
      if (Object.hasOwn(overrides, key)) return overrides[key as keyof T]
      const value: unknown = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/** Who gets a notification, and where the errors go. */
interface Delivery {
  notify: Notify
  onError(error: unknown): void
}

/**
 * Sends `payload` to each user of `usersOf`. The store has the change already, so an error of
 * `usersOf` or `notify` goes to `onError` and does not reject the write.
 */
async function send(
  { notify, onError }: Delivery,
  usersOf: () => readonly string[] | Promise<readonly string[]>,
  payload: BenchdogNotification,
): Promise<void> {
  let users: readonly string[]
  try {
    users = await usersOf()
  } catch (error) {
    onError(error)
    return
  }
  for (const user of users) {
    try {
      await notify(user, payload)
    } catch (error) {
      onError(error)
    }
  }
}

/**
 * Wraps a Benchdog `ApprovalStore` (for `createAdminApi({ approvals })`). A new request sends
 * `benchdog.approval-requested` to each approver except the person who asked. A decision sends
 * `benchdog.approval-approved` or `benchdog.approval-rejected` to the person who asked.
 */
export function notifyApprovals<S extends ApprovalStoreLike>(
  store: S,
  options: NotifyApprovalsOptions,
): S {
  const { notify, approvers, onError = console.error } = options
  const target = (approval: ApprovalLike) => ({ type: 'benchdog-approval', id: approval.id })
  return wrap<ApprovalStoreLike>(store, {
    async create(approval) {
      await store.create(approval)
      const others = async () =>
        (await approvers(approval.environment)).filter(user => user !== approval.requestedBy)
      await send({ notify, onError }, others, {
        verb: 'benchdog.approval-requested',
        actor: { type: 'user', id: approval.requestedBy },
        target: target(approval),
        attributes: { environment: approval.environment, body: approval.reason },
      })
    },
    async decide(environment, id, next) {
      const decided = await store.decide(environment, id, next)
      if (!decided) return decided
      await send({ notify, onError }, () => [decided.requestedBy], {
        verb: `benchdog.approval-${decided.state}`,
        actor: { type: 'user', id: decided.decidedBy ?? 'benchdog' },
        target: target(decided),
        attributes: {
          environment,
          ...(decided.decisionReason ? { body: decided.decisionReason } : {}),
        },
      })
      return decided
    },
  }) as S
}

/** The fields of a Benchdog `AuditEntry` that the binding reads. */
export interface AuditEntryLike {
  environment: string
  flag?: string
  action: string
  actor: { id: string }
  reason?: string
}

/** The method of a Benchdog `FlagStore` that the binding wraps. */
export interface FlagStoreLike {
  write(environment: string, change: never, audit: never): Promise<AuditEntryLike>
}

export interface NotifySchedulesOptions {
  notify: Notify
  /** The users to tell about an applied scheduled change of `flag`. */
  recipients(environment: string, flag: string): readonly string[] | Promise<readonly string[]>
  /** Gets each error of `notify` and `recipients`. The change stays. Default `console.error`. */
  onError?(error: unknown): void
}

/**
 * Wraps a Benchdog `FlagStore`. Each write with the audit action `schedule.apply` (from
 * `applyDueSchedules` or `startScheduler`) sends `benchdog.schedule-applied` to the recipients.
 */
export function notifySchedules<S extends FlagStoreLike>(
  store: S,
  options: NotifySchedulesOptions,
): S {
  const { notify, recipients, onError = console.error } = options
  return wrap<FlagStoreLike>(store, {
    async write(environment, change, audit) {
      const entry = await store.write(environment, change, audit)
      const { flag } = entry
      if (entry.action === 'schedule.apply' && flag !== undefined) {
        await send({ notify, onError }, () => recipients(environment, flag), {
          verb: 'benchdog.schedule-applied',
          actor: { type: 'user', id: entry.actor.id },
          target: { type: 'benchdog-flag', id: flag },
          attributes: { environment, ...(entry.reason ? { body: entry.reason } : {}) },
        })
      }
      return entry
    },
  }) as S
}
