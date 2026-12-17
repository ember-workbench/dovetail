// The toast bridge (ADR 0009). It shows new notifications and sync events in the Joinery
// Toaster. Dovetail has no toast component: the bridge calls the toast functions of the host.
import type { SyncClient, SyncState } from '@dovetail-ts/core'
import { format } from './message.ts'
import type { NotificationInbox } from './inbox.ts'
import type { Translate } from './i18n.ts'
import { messages } from './messages.ts'

/** The options of one toast: a subset of the `ExternalToast` of Joinery. */
export interface ToastOptions {
  id?: string | number
}

type Show = (title: string, options?: ToastOptions) => string | number

/** The toast functions that the bridge uses. `toastsFor(owner)` of `@ember-joinery/ember` fits. */
export interface ToastSink {
  message: Show
  success: Show
  warning: Show
  error: Show
}

/** The sync events that make a toast. Put a name in `mute` to stop its toasts. */
export type SyncEvent = 'offline' | 'online' | 'dead-letter' | 'rollback'

export interface ToastBridgeOptions {
  toasts: ToastSink
  /** The new notifications of this inbox make toasts. */
  inbox?: NotificationInbox
  /** The sync events of this client make toasts. */
  client?: SyncClient
  /** The notification verbs that make a toast. The default is all verbs. */
  types?: readonly string[]
  /** The notification verbs and the sync events that never make a toast. */
  mute?: readonly string[]
  /** Makes the text of a toast. The default is the English of msgid `format`. */
  t?: Translate
}

/** Shows the toasts. Returns a function that stops the bridge. */
export function bridgeToasts({
  toasts,
  inbox,
  client,
  types,
  mute = [],
  t = format,
}: ToastBridgeOptions) {
  const on = (name: string) => !mute.includes(name)
  const stops: (() => void)[] = []

  if (inbox) {
    stops.push(
      inbox.onNotification(item => {
        if (item.read || !on(item.verb) || (types && !types.includes(item.verb))) return
        toasts.message(inbox.describe(item), { id: `dovetail-notification-${item.id}` })
      }),
    )
  }

  if (client) stops.push(bridgeSync(client, toasts, t, on))

  return () => {
    for (const stop of stops.splice(0)) stop()
  }
}

/** Shows the toasts of the sync events of `client`. Returns a function that stops them. */
function bridgeSync(
  client: SyncClient,
  toasts: ToastSink,
  t: Translate,
  on: (name: string) => boolean,
): () => void {
  let online = client.state.online
  const shown = new Set<string>([
    ...client.state.errors.map(e => e.id),
    ...client.state.deadLetters.map(d => d.id),
  ])
  /** True when the item is new. It marks the item as shown. */
  const isNew = (id: string) => {
    if (shown.has(id)) return false
    shown.add(id)
    return true
  }
  const showNetwork = (state: SyncState) => {
    if (state.online === online) return
    online = state.online
    const id = 'dovetail-network'
    if (!online && on('offline')) {
      toasts.warning(t(messages.toastOffline), { id })
    } else if (online && on('online')) {
      toasts.success(t(messages.toastOnline), { id })
    }
  }
  return client.onChange(state => {
    showNetwork(state)
    for (const error of state.errors) {
      if (isNew(error.id) && on('rollback')) {
        toasts.error(t(messages.toastRollback), { id: `dovetail-write-${error.id}` })
      }
    }
    for (const letter of state.deadLetters) {
      if (isNew(letter.id) && on('dead-letter')) {
        toasts.error(t(messages.toastDeadLetter), { id: `dovetail-write-${letter.id}` })
      }
    }
  })
}
