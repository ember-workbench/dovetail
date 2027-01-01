// Notifications (ADR 0009). A notification is a JSON:API resource of type `notification`. The
// server sends it on the store feed of the per-user room, so it enters the store like any record.
import type { JsonObject, Resource, ResourceIdentifier } from './messages'
import type { Checker } from './parse'

export const NOTIFICATION_TYPE = 'notification'

const USER_ROOM_PREFIX = 'user:'

/** The per-user room of `userId`. The server sends the notifications of the user to it. */
export function userRoom(userId: string): string {
  if (userId.length === 0) throw new Error('userRoom needs a user id')
  return `${USER_ROOM_PREFIX}${userId}`
}

/** True when `room` is a per-user room. */
export function isUserRoom(room: string): boolean {
  return room.startsWith(USER_ROOM_PREFIX) && room.length > USER_ROOM_PREFIX.length
}

/** The attributes of a notification. The times are ISO 8601 date-times. */
export interface NotificationAttributes extends JsonObject {
  verb: string
  createdAt: string
  readAt: string | null
  seenAt: string | null
  archivedAt: string | null
}

/** A notification: an actor, a verb, a target, a time, and the read and seen state. */
export interface NotificationResource extends Resource {
  type: typeof NOTIFICATION_TYPE
  attributes: NotificationAttributes
  relationships: {
    actor: { data: ResourceIdentifier }
    target: { data: ResourceIdentifier }
  }
}

const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

/** True when a notification can have `value`, which is no time, at `key`. */
function canLackTime(key: string, value: unknown, partial: boolean): boolean {
  if (value === undefined) return partial || key === 'archivedAt'
  return value === null && key !== 'createdAt'
}

/** Checks the times of a notification. */
function checkTimes(
  c: Checker,
  attributes: Record<string, unknown>,
  path: string,
  partial: boolean,
): void {
  for (const key of ['createdAt', 'readAt', 'seenAt', 'archivedAt']) {
    const value = attributes[key]
    if (canLackTime(key, value, partial)) continue
    const text = c.string(value, `${path}.${key}`)
    if (!DATE_TIME.test(text) || Number.isNaN(Date.parse(text))) {
      c.fail(`${path}.${key}`, 'must be an ISO 8601 date-time')
    }
  }
}

/** Checks the actor and the target of a notification. */
function checkRelationships(c: Checker, value: unknown, path: string): void {
  const relationships = c.object(value, path)
  for (const name of ['actor', 'target']) {
    const relationship = c.object(relationships[name], `${path}.${name}`)
    c.identifier(relationship['data'], `${path}.${name}.data`)
  }
}

/**
 * The notification checks of parseMessage, for a resource of type `notification`. A `partial`
 * resource (a client write to the per-user room) can leave out each field. It has only the times
 * that change, and the server takes only `readAt`, `seenAt` and `archivedAt` from it.
 */
export function checkNotification(
  c: Checker,
  resource: Record<string, unknown>,
  path: string,
  partial = false,
): void {
  if (partial && resource['attributes'] === undefined) return
  const attributes = c.object(resource['attributes'], `${path}.attributes`)
  if (!partial || attributes['verb'] !== undefined)
    c.name(attributes['verb'], `${path}.attributes.verb`)
  checkTimes(c, attributes, `${path}.attributes`, partial)
  if (partial && resource['relationships'] === undefined) return
  checkRelationships(c, resource['relationships'], `${path}.relationships`)
}
