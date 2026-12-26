// Activity feeds (ADR 0009, ADR 0016). An activity event has the fields of a notification
// (verb, actor, time, target), and the `ActivityEvent` of `@dovetail-ts/tiptap` fits it too. The
// feed groups the events of one actor and one verb in a short time: "Ana edited 3 notes".
import { tracked } from '@glimmer/tracking'
import type { ResourceIdentifier } from '@dovetail-ts/protocol'
import type { NotificationItem } from './inbox.ts'

/** One event of a feed. A Tiptap `ActivityEvent` and a notification both fit. */
export interface ActivityEvent {
  verb: string
  /** The user id, or the resource identifier of the actor. */
  actor: string | ResourceIdentifier
  /** An ISO 8601 date-time. */
  createdAt: string
  /** The record that the event changed. An event with no target matches each scope. */
  target?: ResourceIdentifier
}

/** Events of one actor and one verb, the newest first. */
export interface ActivityGroup {
  /** A stable key: the actor, the verb and the time of the newest event. */
  key: string
  /** The id of the actor. */
  actor: string
  verb: string
  /** The time of the newest event. */
  createdAt: string
  count: number
  events: ActivityEvent[]
}

export interface GroupOptions {
  /** The time in milliseconds that one group can span. The default is 5 minutes. */
  window?: number
  /** Keeps only the events of this record, room, document or team. */
  scope?: ResourceIdentifier
}

const actorId = (event: ActivityEvent) =>
  typeof event.actor === 'string' ? event.actor : event.actor.id

const inScope = (event: ActivityEvent, scope: ResourceIdentifier | undefined) =>
  !scope || !event.target || (event.target.type === scope.type && event.target.id === scope.id)

/** True when `event` of `actor` belongs to the group `last`. */
const joins = (last: ActivityGroup, event: ActivityEvent, actor: string, window: number) =>
  last.actor === actor &&
  last.verb === event.verb &&
  Date.parse(last.createdAt) - Date.parse(event.createdAt) <= window

/** The events of `events` in groups, the newest group first. */
export function groupActivity(
  events: readonly ActivityEvent[],
  { window = 5 * 60_000, scope }: GroupOptions = {},
): ActivityGroup[] {
  const sorted = events
    .filter(e => inScope(e, scope))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const groups: ActivityGroup[] = []
  for (const event of sorted) {
    const actor = actorId(event)
    const last = groups.at(-1)
    if (last && joins(last, event, actor, window)) {
      last.events.push(event)
      last.count++
      continue
    }
    groups.push({
      key: `${actor}:${event.verb}:${event.createdAt}`,
      actor,
      verb: event.verb,
      createdAt: event.createdAt,
      count: 1,
      events: [event],
    })
  }
  return groups
}

/**
 * The text of a group: "ana edited 3 notes", "ana edited note n1" or "ana commented 2 times". It
 * counts each target one time.
 */
export function describeGroup(
  group: ActivityGroup,
  actorName: (id: string) => string = id => id,
): string {
  const who = `${actorName(group.actor)} ${group.verb}`
  const first = group.events[0]?.target
  if (group.count === 1) return first ? `${who} ${first.type} ${first.id}` : who
  const types = new Set(group.events.map(e => e.target?.type))
  const type = types.size === 1 ? [...types][0] : undefined
  if (!type) return `${who} ${group.count} times`
  const ids = new Set(group.events.map(e => e.target?.id))
  return ids.size === 1 ? `${who} ${type} ${first?.id}` : `${who} ${ids.size} ${type}s`
}

/** The activity events of notifications. */
export function notificationActivity(items: readonly NotificationItem[]): ActivityEvent[] {
  return items.map(({ verb, actor, createdAt, target }) => ({ verb, actor, createdAt, target }))
}

/** A live list of events. Give `log.add` as the `onActivity` of the Tiptap extension. */
export class ActivityLog {
  @tracked events: readonly ActivityEvent[] = []

  /** Adds an event. */
  add = (event: ActivityEvent): void => {
    this.events = [...this.events, event]
  }
}
