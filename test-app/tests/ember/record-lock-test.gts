// <Dovetail::RecordLock>, with a real server, its lock endpoint and `dovetail.recordLock()`.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render } from '@ember/test-helpers'
import { testId } from '@harnessed-ts/core'
import { ember } from '@harnessed-ts/ember'
import { pseudo } from 'msgid'
import { RecordLock, messages } from '@dovetail-ts/ember'
import { RecordLockHarness, StringsHarness } from '@dovetail-ts/test-support'
import { LockDemo } from 'test-app/stories/ember/locks'
import { setupRetries } from './world.ts'
import { translatorOf } from '../helpers/translator.ts'

module('Ember | <Dovetail::RecordLock>', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('lets the user start and end the edit of a free record', async function () {
    const demo = new LockDemo()
    await render(<template><RecordLock @lock={{demo.ana}} /></template>)
    const lock = new RecordLockHarness(ember())
    await lock.state.should.equal('free')
    await lock.message.should.equal('No user edits this record.')
    await lock.action.should.equal('edit')
    await lock.edit()
    await lock.state.should.equal('mine')
    await lock.message.should.equal('You edit this record. Other users cannot change it.')
    await lock.action.should.equal('done')
    // The feed can show the lock before the request of the Edit button ends.
    await lock.isPending.should.equal(false)
    await lock.done()
    await lock.state.should.equal('free')
    await lock.action.should.equal('edit')
    demo.stop()
  })

  test('shows who edits the record, live, with no button', async function () {
    const demo = new LockDemo()
    await render(<template><RecordLock @lock={{demo.ana}} /></template>)
    const lock = new RecordLockHarness(ember())
    await lock.state.should.equal('free')
    await demo.ben.acquire()
    await lock.state.should.equal('theirs')
    await lock.message.should.equal('Ben Okafor edits this record.')
    await lock.action.should.equal(null)
    await demo.ben.release()
    await lock.state.should.equal('free')
    demo.stop()
  })

  test('shows the holder when the user asks for a lock that another user has', async function () {
    const demo = new LockDemo()
    await demo.ben.acquire()
    // The lock is in the server only: this view did not get the feed yet.
    demo.ana.lock = null
    await render(<template><RecordLock @lock={{demo.ana}} /></template>)
    const lock = new RecordLockHarness(ember())
    await lock.edit()
    await lock.state.should.equal('theirs')
    await lock.error.should.equal(null)
    demo.stop()
  })

  test('lets a user take the lock over, and tells the user that lost it', async function () {
    const demo = new LockDemo()
    demo.canTakeOver = true
    await demo.ben.acquire()
    await render(
      <template>
        <RecordLock data-test-ana @lock={{demo.ana}} @canTakeOver={{true}} />
        <RecordLock data-test-ben @lock={{demo.ben}} @canTakeOver={{true}} />
      </template>,
    )
    const ana = RecordLockHarness.at(ember(), testId('ana'))
    const ben = RecordLockHarness.at(ember(), testId('ben'))
    await ana.state.should.equal('theirs')
    await ana.action.should.equal('take-over')
    await ben.lost.should.equal(null)
    await ana.takeOver()
    await ana.state.should.equal('mine')
    await ben.state.should.equal('theirs')
    await ben.lost.should.equal('Ana Lima took the lock from you.')
    demo.stop()
  })

  test('shows the error of a take-over that the server refuses', async function () {
    const demo = new LockDemo()
    await demo.ben.acquire()
    await render(<template><RecordLock @lock={{demo.ana}} @canTakeOver={{true}} /></template>)
    const lock = new RecordLockHarness(ember())
    await lock.state.should.equal('theirs')
    await lock.takeOver()
    await lock.error.should.equal('The lock request failed: The server answered 403.')
    await lock.state.should.equal('theirs')
    demo.stop()
  })

  test('each built-in string goes through the translator', async function () {
    const demo = new LockDemo()
    this.owner.register('translator:main', pseudo(), { instantiate: false })
    const taken = new LockDemo({ canTakeOver: true })
    const lost = new LockDemo({ canTakeOver: true })
    const mine = new LockDemo()
    await taken.ben.acquire()
    await taken.ana.takeOver()
    await lost.ana.acquire()
    await lost.ben.takeOver()
    await mine.ana.acquire()
    lost.ana.error = 'x'
    await render(
      <template>
        <div data-test-page>
          <RecordLock @lock={{demo.ana}} />
          <RecordLock @lock={{mine.ana}} />
          <RecordLock @lock={{taken.ben}} @canTakeOver={{true}} />
          <RecordLock @lock={{lost.ana}} @canTakeOver={{true}} />
        </div>
      </template>,
    )
    await StringsHarness.at(ember(), testId('page'))
      .untranslated('Ana Lima', 'Ben Okafor', 'x')
      .should.eql([])
    for (const other of [taken, lost, mine]) other.stop()
    demo.stop()
  })

  test('shows the text of the translator', async function () {
    const demo = new LockDemo()
    this.owner.register(
      'translator:main',
      translatorOf({
        [messages.lockFree.id]: 'Personne ne modifie cette fiche.',
        [messages.lockEdit.id]: 'Modifier',
      }),
      { instantiate: false },
    )
    await render(<template><RecordLock @lock={{demo.ana}} /></template>)
    const lock = new RecordLockHarness(ember())
    await lock.message.should.equal('Personne ne modifie cette fiche.')
    await lock.text.should.include('Modifier')
    demo.stop()
  })
})

module('Ember | dovetail.recordLock()', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('makes the lock of a record with the token and the endpoint of the service', async function () {
    const { world } = await import('./world.ts')
    const { recordLocks } = await import('@dovetail-ts/server/browser')
    const w = world({
      server: { authenticate: token => (token ? { id: token } : null), authorize: () => true },
    })
    const locks = recordLocks(w.server)
    const fetch = (url: string, init?: RequestInit) =>
      locks.fetch(new Request(new URL(url, 'https://app.test'), init))
    const dovetail = await w.configure(this.owner, undefined, {}, undefined, {
      getToken: () => 'u1',
      recordLocks: { url: '/dovetail/locks', fetch },
    })
    const live = dovetail.recordLock(this.owner, { type: 'note', id: '7' })
    await render(<template><RecordLock @lock={{live}} /></template>)
    const lock = new RecordLockHarness(ember())
    await lock.edit()
    await lock.state.should.equal('mine')
    await locks.takeOver({ type: 'note', id: '7' }, { id: 'u2' })
    await lock.state.should.equal('theirs')
    await lock.lost.should.equal('Another user took the lock from you.')
    w.destroy()
  })
})
