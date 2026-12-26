// <Dovetail::Inbox>: the Unread and All tabs on an in-page Dovetail server.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import { Inbox } from '@dovetail-ts/notifications'
import { FakeClock, InboxHarness } from '@dovetail-ts/test-support'
import { demo } from 'test-app/stories/notifications/demo'
import { settle } from './settle.ts'
import type { DemoOptions } from 'test-app/stories/notifications/demo'

const SEED: DemoOptions['seed'] = [
  { verb: 'commented', actor: 'u2', target: 'note-1', minutesAgo: 30 },
  { verb: 'mentioned', actor: 'u3', target: 'note-2', minutesAgo: 20 },
  { verb: 'assigned', actor: 'u4', target: 'note-3', minutesAgo: 10, read: true },
]

module('Notifications | Inbox', function (hooks) {
  setupRenderingTest(hooks)
  let stop = () => {}
  hooks.afterEach(() => stop())

  async function start(options: DemoOptions = {}) {
    const clock = new FakeClock(Date.parse('2026-12-03T10:00:00Z'))
    const d = demo({ clock, ...options })
    stop = d.stop
    await d.ready
    await settle(clock)
    const inbox = d.inbox
    await render(<template><Inbox @inbox={{inbox}} /></template>)
    return { d, clock, h: new InboxHarness(ember()) }
  }

  test('shows the unread notifications first, the newest at the top', async function () {
    const { h } = await start({ seed: SEED })
    await h.state.should.equal('ready')
    await h.selectedTab.should.equal('Unread 2')
    await h.notifications.should.deep.equal(['Bo mentioned on note-2', 'Ana commented on note-1'])
    await h.showAll()
    await h.notifications.should.deep.equal([
      'Cy assigned on note-3',
      'Bo mentioned on note-2',
      'Ana commented on note-1',
    ])
    await h.states.should.deep.equal(['read', 'unread', 'unread'])
    await h.notification(0).canMarkRead.should.equal(false)
  })

  test('shows an empty state for each tab', async function () {
    const { h } = await start({ seed: [{ ...SEED[2]! }] })
    await h.state.should.equal('empty')
    await h.emptyText.should.equal('You are all caught up.')
    await h.showAll()
    await h.state.should.equal('ready')
    await h.emptyText.should.be.null()
  })

  test('shows the empty state of the All tab with no notification', async function () {
    const { h } = await start()
    await h.showAll()
    await h.emptyText.should.equal('No notifications yet.')
  })

  test('marks one notification as read, offline too', async function () {
    const { d, clock, h } = await start({ seed: SEED })
    d.network.set('offline')
    await settle(clock)
    await h.markRead(0)
    await h.notifications.should.deep.equal(['Ana commented on note-1'])
    await h.selectedTab.should.equal('Unread 1')
    d.network.set('online')
    await settle(clock, 1000)
    await h.notifications.should.deep.equal(['Ana commented on note-1'])
  })

  test('marks all as read, and archives', async function () {
    const { clock, h } = await start({ seed: SEED })
    await h.canMarkAllRead.should.equal(true)
    await h.markAllRead()
    await settle(clock)
    await h.emptyText.should.equal('You are all caught up.')
    await h.canMarkAllRead.should.equal(false)
    await h.showAll()
    await h.archive(0)
    await h.notifications.should.deep.equal(['Bo mentioned on note-2', 'Ana commented on note-1'])
  })

  test('shows a live notification at the top', async function () {
    const { d, clock, h } = await start({ seed: SEED })
    await d.notify('replied', 'u4', 'note-9')
    await settle(clock)
    await h.notifications.should.deep.equal([
      'Cy replied on note-9',
      'Bo mentioned on note-2',
      'Ana commented on note-1',
    ])
  })

  test('loads older pages', async function () {
    const { clock, h } = await start({ seed: SEED, inbox: { pageSize: 2 } })
    await h.showAll()
    await h.notifications.should.deep.equal(['Cy assigned on note-3', 'Bo mentioned on note-2'])
    await h.hasMore.should.equal(true)
    await h.loadMore()
    await settle(clock)
    await h.notifications.should.have.length(3)
    await h.hasMore.should.equal(false)
  })

  test('shows an error, and loads again on retry', async function () {
    const { d, clock, h } = await start({ seed: SEED, failHttp: true })
    await h.state.should.equal('error')
    await h.errorText.should.match(/^The inbox could not reach the server\./)
    d.http.fail = false
    await h.retry()
    await settle(clock)
    await h.state.should.equal('ready')
    await h.errorText.should.be.null()
    await h.notifications.should.have.length(2)
  })

  test('retries a mark all as read that failed', async function () {
    const { d, clock, h } = await start({ seed: SEED })
    d.http.fail = true
    await h.markAllRead()
    await settle(clock)
    await h.state.should.equal('error')
    await h.selectedTab.should.equal('Unread 2')
    d.http.fail = false
    await h.retry()
    await settle(clock)
    await h.errorText.should.be.null()
    await h.selectedTab.should.equal('Unread')
  })

  test('moves the focus to the next item after mark as read, and to the tabs at the end', async function () {
    const { h } = await start({ seed: SEED })
    await h.markRead(0)
    await h.focused.should.equal('Mark as read: Ana commented on note-1')
    await h.markRead(0)
    await h.emptyText.should.equal('You are all caught up.')
    await h.focused.should.equal('Unread')
  })

  test('moves the focus to the item before when the last item goes', async function () {
    const { h } = await start({ seed: SEED })
    await h.markRead(1)
    await h.focused.should.equal('Mark as read: Bo mentioned on note-2')
  })

  test('keeps the focus in the row after a mark as read in the All tab', async function () {
    const { h } = await start({ seed: SEED })
    await h.showAll()
    await h.markRead(1)
    await h.notifications.should.have.length(3)
    await h.focused.should.equal('Archive: Bo mentioned on note-2')
  })

  test('moves the focus to the next item after an archive', async function () {
    const { h } = await start({ seed: SEED })
    await h.showAll()
    await h.archive(0)
    await h.focused.should.equal('Mark as read: Bo mentioned on note-2')
  })

  test('moves between the tabs with the arrow keys', async function () {
    const { h } = await start({ seed: SEED })
    await h.selectedTab.should.equal('Unread 2')
    await h.pressOnTab('ArrowRight')
    await h.selectedTab.should.equal('All')
    await h.pressOnTab('ArrowLeft')
    await h.selectedTab.should.equal('Unread 2')
  })
})
