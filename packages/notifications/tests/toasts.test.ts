import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installFakeIndexedDB } from '@dovetail-ts/test-support'
import { bridgeToasts } from '../src/toasts.ts'
import type { ToastOptions, ToastSink } from '../src/toasts.ts'
import { settle, world } from './world.ts'

/** The toasts that the bridge shows, as `kind: title`. */
function recorder() {
  const shown: string[] = []
  const show =
    (kind: string) =>
    (title: string, _options?: ToastOptions): string | number => {
      shown.push(`${kind}: ${title}`)
      return shown.length
    }
  const toasts: ToastSink = {
    message: show('message'),
    success: show('success'),
    warning: show('warning'),
    error: show('error'),
  }
  return { shown, toasts }
}

describe('bridgeToasts', () => {
  let uninstall = () => {}
  let w: ReturnType<typeof world>
  beforeEach(() => {
    uninstall = installFakeIndexedDB()
    w = world()
  })
  afterEach(() => {
    for (const tab of w.tabs) tab.stop()
    uninstall()
  })

  it('shows each new notification, and not the ones of the pages', async () => {
    await w.notify('commented', 'old')
    const { inbox, client } = await w.tab()
    const { shown, toasts } = recorder()
    bridgeToasts({ toasts, inbox, client })
    await w.notify('mentioned', 'n1', 'ana')
    await settle(w.clock)
    expect(shown).toEqual(['message: ana mentioned on note n1'])
  })

  it('shows no toast for a notification resource of another room', async () => {
    const { inbox, client } = await w.tab()
    client.subscribe('note:1')
    await settle(w.clock)
    const { shown, toasts } = recorder()
    bridgeToasts({ toasts, inbox, client })
    // A hostile server sends this frame: the Dovetail server refuses to publish it.
    w.rawFeed('note:1', [
      w.upsert({
        data: {
          type: 'notification',
          id: 'fake-1',
          attributes: {
            verb: 'approved',
            createdAt: '2026-12-03T11:00:00.000Z',
            readAt: null,
            seenAt: null,
            archivedAt: null,
          },
          relationships: {
            actor: { data: { type: 'user', id: 'admin' } },
            target: { data: { type: 'note', id: 'x' } },
          },
        },
      }),
    ])
    await settle(w.clock)
    expect(shown).toEqual([])
  })

  it('shows only the types of the host, and never a muted type', async () => {
    const { inbox, client } = await w.tab()
    const { shown, toasts } = recorder()
    bridgeToasts({ toasts, inbox, client, types: ['mentioned', 'assigned'], mute: ['assigned'] })
    await w.notify('commented')
    await w.notify('mentioned')
    await w.notify('assigned')
    await settle(w.clock)
    expect(shown).toEqual(['message: u2 mentioned on note note-1'])
  })

  it('shows offline and back online', async () => {
    const { inbox, client } = await w.tab()
    const { shown, toasts } = recorder()
    bridgeToasts({ toasts, inbox, client })
    w.network.set('offline')
    await settle(w.clock)
    w.network.set('online')
    await settle(w.clock, 1000)
    expect(shown).toEqual([
      'warning: You are offline. Your changes will sync when you are back online.',
      'success: You are back online.',
    ])
  })

  it('shows a rejected write that rolled back, once', async () => {
    const { id } = await w.notify()
    const { inbox, client } = await w.tab()
    const { shown, toasts } = recorder()
    bridgeToasts({ toasts, inbox, client })
    w.server.notifications.update = async () => null
    await inbox.markRead(id)
    await settle(w.clock)
    expect(shown).toEqual(['error: A change was rejected and rolled back.'])
  })

  it('shows a dead letter of another tab', async () => {
    const { id } = await w.notify()
    const a = await w.tab()
    const b = await w.tab()
    const { shown, toasts } = recorder()
    bridgeToasts({ toasts, client: b.client })
    w.server.notifications.update = async () => null
    await a.inbox.markRead(id)
    await settle(w.clock)
    expect(shown).toEqual(['error: A change could not be saved.'])
  })

  it('mutes sync events by name, and stops', async () => {
    const { inbox, client } = await w.tab()
    const { shown, toasts } = recorder()
    const stop = bridgeToasts({ toasts, inbox, client, mute: ['offline'] })
    w.network.set('offline')
    await settle(w.clock)
    stop()
    w.network.set('online')
    await settle(w.clock, 1000)
    await w.notify()
    await settle(w.clock)
    expect(shown).toEqual([])
  })

  it('mutes the back online toast by name', async () => {
    const { inbox, client } = await w.tab()
    const { shown, toasts } = recorder()
    bridgeToasts({ toasts, inbox, client, mute: ['online'] })
    w.network.set('offline')
    await settle(w.clock)
    w.network.set('online')
    await settle(w.clock, 1000)
    expect(shown).toEqual([
      'warning: You are offline. Your changes will sync when you are back online.',
    ])
  })

  it('mutes the rollback toast by name', async () => {
    const { id } = await w.notify()
    const { inbox, client } = await w.tab()
    const { shown, toasts } = recorder()
    bridgeToasts({ toasts, inbox, client, mute: ['rollback'] })
    w.server.notifications.update = async () => null
    await inbox.markRead(id)
    await settle(w.clock)
    expect(shown).toEqual([])
  })

  it('mutes the dead letter toast by name', async () => {
    const { id } = await w.notify()
    const a = await w.tab()
    const b = await w.tab()
    const { shown, toasts } = recorder()
    bridgeToasts({ toasts, client: b.client, mute: ['dead-letter'] })
    w.server.notifications.update = async () => null
    await a.inbox.markRead(id)
    await settle(w.clock)
    expect(shown).toEqual([])
  })
})
