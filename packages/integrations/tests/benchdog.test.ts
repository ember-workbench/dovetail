import { afterEach, describe, expect, it, vi } from 'vitest'
import { createClient, defineFlags } from '@benchdog-ts/client'
import { MemoryApprovalStore, MemoryStore, applyDueSchedules } from '@benchdog-ts/core'
import type { Approval } from '@benchdog-ts/core'
import { parseMessage } from '@dovetail-ts/protocol'
import {
  benchdogRoom,
  dovetailChangeFeed,
  liveFlags,
  notifyApprovals,
  notifySchedules,
} from '../src/benchdog.ts'
import type { BenchdogNotification } from '../src/benchdog.ts'
import { until, world } from './world.ts'

let current: ReturnType<typeof world> | undefined
afterEach(() => current?.close())

const flags = defineFlags({ 'new-checkout': { type: 'boolean' } })

/** A Benchdog API that serves `enabled` as the value of `new-checkout`. */
function api(state: { enabled: boolean }) {
  return vi.fn(async () =>
    Response.json({
      environment: 'production',
      generatedAt: '2026-12-03T00:00:00Z',
      flags: { 'new-checkout': { value: state.enabled, variation: null } },
    }),
  )
}

describe('flag changes through a Dovetail room', () => {
  it('fetches the flags again when the server feed says that they changed', async () => {
    const w = (current = world())
    const state = { enabled: false }
    const fetch = api(state)
    const client = createClient({ flags, fetch, environment: 'production' })
    await client.ready()
    expect(client.enabled('new-checkout')).toBe(false)

    const connection = w.connection()
    connection.connect()
    const stop = liveFlags(client, connection, 'production')
    expect(connection.rooms).toEqual([benchdogRoom('production')])
    await until(() => connection.isOpen)
    await connection.ping()

    const feed = dovetailChangeFeed(w.server)
    state.enabled = true
    await feed.publish('production')
    await until(() => client.enabled('new-checkout'))
    expect(fetch).toHaveBeenCalledTimes(2)

    // A change can come while the client is offline, so a reconnect fetches the flags again.
    w.network.set('offline')
    await until(() => connection.state.value === 'offline')
    w.network.set('online')
    await until(() => fetch.mock.calls.length === 3)
    stop()
    expect(connection.rooms).toEqual([])
  })

  it('sends a feed document that the protocol accepts, and calls the local listeners', async () => {
    const published: unknown[] = []
    const feed = dovetailChangeFeed({
      publish: (room, document) =>
        published.push({ type: 'feed', room, cursor: '1', ops: [{ op: 'upsert', document }] }),
    })
    const listener = vi.fn()
    const off = feed.subscribe('production', listener)
    feed.subscribe('staging', () => {
      throw new Error('not this environment')
    })
    await feed.publish('production')
    off()
    await feed.publish('production')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(published).toHaveLength(2)
    expect(parseMessage(JSON.stringify(published[0])).ok).toBe(true)
  })
})

describe('Benchdog notifications', () => {
  const approval = (id: string): Approval => ({
    id,
    environment: 'production',
    state: 'pending',
    requestedBy: 'ana',
    requestedAt: '2026-12-03T00:00:00Z',
    reason: 'Turn on the new checkout',
    decidedBy: null,
    change: { kind: 'deleteFlag', key: 'old-checkout' },
  })

  it('tells each approver about a new approval request, but not the person who asked', async () => {
    const sent: [string, BenchdogNotification][] = []
    const approvals = notifyApprovals(new MemoryApprovalStore(), {
      notify: async (user, payload) => void sent.push([user, payload]),
      approvers: () => ['ana', 'ben', 'cy'],
    })
    await approvals.create(approval('a1'))
    expect(await approvals.get('production', 'a1')).toMatchObject({ state: 'pending' })
    expect(sent).toEqual([
      [
        'ben',
        {
          verb: 'benchdog.approval-requested',
          actor: { type: 'user', id: 'ana' },
          target: { type: 'benchdog-approval', id: 'a1' },
          attributes: { environment: 'production', body: 'Turn on the new checkout' },
        },
      ],
      ['cy', expect.objectContaining({ verb: 'benchdog.approval-requested' })],
    ])
  })

  it('tells the person who asked about the decision', async () => {
    const sent: [string, BenchdogNotification][] = []
    const approvals = notifyApprovals(new MemoryApprovalStore(), {
      notify: async (user, payload) => void sent.push([user, payload]),
      approvers: () => [],
    })
    await approvals.create(approval('a1'))
    await approvals.decide('production', 'a1', {
      state: 'rejected',
      decidedBy: 'ben',
      decisionReason: 'Not now',
    })
    // A second decision changes nothing, so it sends nothing.
    await approvals.decide('production', 'a1', { state: 'approved', decidedBy: 'cy' })
    expect(sent).toEqual([
      [
        'ana',
        {
          verb: 'benchdog.approval-rejected',
          actor: { type: 'user', id: 'ben' },
          target: { type: 'benchdog-approval', id: 'a1' },
          attributes: { environment: 'production', body: 'Not now' },
        },
      ],
    ])
  })

  it('keeps the approval when a notification fails', async () => {
    const onError = vi.fn()
    const approvals = notifyApprovals(new MemoryApprovalStore(), {
      notify: async () => {
        throw new Error('down')
      },
      approvers: () => ['ben'],
      onError,
    })
    await approvals.create(approval('a1'))
    expect(await approvals.list('production')).toHaveLength(1)
    expect(onError).toHaveBeenCalledWith(new Error('down'))
  })

  it('keeps the approval and the change when the list of users fails', async () => {
    const onError = vi.fn()
    const notify = vi.fn()
    const fail = async () => {
      throw new Error('no directory')
    }
    const approvals = notifyApprovals(new MemoryApprovalStore(), {
      notify,
      approvers: fail,
      onError,
    })
    await approvals.create(approval('a1'))
    expect(await approvals.list('production')).toHaveLength(1)
    expect(onError).toHaveBeenCalledWith(new Error('no directory'))

    const entry = { environment: 'production', flag: 'f', action: 'schedule.apply' }
    const store = notifySchedules(
      { write: async () => ({ ...entry, actor: { id: 'ana' } }) },
      { notify, recipients: fail, onError },
    )
    const write = store.write as (...args: unknown[]) => Promise<unknown>
    expect(await write('production', {}, {})).toMatchObject(entry)
    expect(onError).toHaveBeenCalledTimes(2)
    expect(notify).not.toHaveBeenCalled()
  })

  it('tells the recipients when the scheduler applies a scheduled change', async () => {
    const sent: [string, BenchdogNotification][] = []
    const now = Date.parse('2026-12-03T12:00:00Z')
    const store = notifySchedules(new MemoryStore({ clock: () => now }), {
      notify: async (user, payload) => void sent.push([user, payload]),
      recipients: () => ['ana'],
    })
    await store.write(
      'production',
      {
        kind: 'putFlag',
        flag: {
          key: 'new-checkout',
          enabled: false,
          schedule: [{ at: '2026-12-03T10:00:00Z', set: { enabled: true } }],
        },
      },
      { actor: { id: 'ana' }, source: 'dashboard' },
    )
    expect(sent).toEqual([])
    expect(await applyDueSchedules(store, 'production', now)).toEqual(['new-checkout'])
    expect((await store.load('production')).flags['new-checkout']?.enabled).toBe(true)
    expect(sent).toEqual([
      [
        'ana',
        {
          verb: 'benchdog.schedule-applied',
          actor: { type: 'user', id: 'benchdog:scheduler' },
          target: { type: 'benchdog-flag', id: 'new-checkout' },
          attributes: {
            environment: 'production',
            body: 'Scheduled change at 2026-12-03T10:00:00Z',
          },
        },
      ],
    ])
  })
})
