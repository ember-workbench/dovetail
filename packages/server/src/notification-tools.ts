// The notification resources of the server: how to make one, find one and change its times.
import { NOTIFICATION_TYPE } from '@dovetail-ts/protocol'
import type { JsonApiDocument, NotificationResource, Resource } from '@dovetail-ts/protocol'
import type { NotifyPayload } from './options'
import type { NotificationChanges, NotificationStore } from './stores'

/** True when the document has a notification resource, in `data` or in `included`. */
export const hasNotification = (document: JsonApiDocument) =>
  [document.data, document.included].flat().some(r => r?.type === NOTIFICATION_TYPE)

/** True for one notification resource, as the data of a document. */
export const isNotification = (data: JsonApiDocument['data']): data is Resource =>
  !!data && !Array.isArray(data) && data.type === NOTIFICATION_TYPE

/** A new notification, that the user did not read or see. */
export const newNotification = (
  payload: NotifyPayload,
  createdAt: string,
): NotificationResource => ({
  type: NOTIFICATION_TYPE,
  id: payload.id ?? crypto.randomUUID(),
  attributes: {
    ...payload.attributes,
    verb: payload.verb,
    createdAt,
    readAt: null,
    seenAt: null,
    archivedAt: null,
  },
  relationships: { actor: { data: payload.actor }, target: { data: payload.target } },
})

/** Sets the times of a notification that have no value yet. Null when it does not exist. */
export async function setTimes(
  store: NotificationStore,
  userId: string,
  { id, attributes }: Resource,
): Promise<NotificationResource | null> {
  // A time goes from null to a value only once. So a queued write with old values does not
  // undo a newer change (for example, a mark read with `archivedAt: null` after an archive).
  const stored = await store.get(userId, id)
  if (!stored) return null
  const changes: NotificationChanges = {}
  for (const key of ['readAt', 'seenAt', 'archivedAt'] as const) {
    const value = attributes?.[key]
    if (typeof value === 'string' && !stored.attributes[key]) changes[key] = value
  }
  return store.update(userId, id, changes)
}
