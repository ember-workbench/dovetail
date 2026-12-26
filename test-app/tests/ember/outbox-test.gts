import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render, settled } from '@ember/test-helpers'
import { destroy } from '@ember/destroyable'
import type Owner from '@ember/owner'
import { ember } from '@harnessed-ts/ember'
import { testId } from '@harnessed-ts/core'
import { LOCAL_LOCKS } from '@dovetail-ts/core'
import type { FileSender } from '@dovetail-ts/core'
import type { DovetailOutboxService } from '@dovetail-ts/ember'
import { DovetailHarness, NetworkSwitch, RecordedHarness } from '@dovetail-ts/test-support'
import { setupRetries } from './world.ts'

let boxes = 0

/** Configures the `dovetail-outbox` service of `owner` on a new database. */
async function configure(owner: Owner, send: FileSender, network = new NetworkSwitch()) {
  const outbox = owner.lookup('service:dovetail-outbox') as DovetailOutboxService
  const dbName = `dovetail-outbox-test-${Date.now()}-${++boxes}`
  const backoff = { base: 10, max: 10 }
  await outbox.configure({
    send,
    dbName,
    network,
    backoff,
    locks: LOCAL_LOCKS,
    channel: undefined,
  })
  return { outbox, network, dbName }
}

const recorded = <T,>(read: () => T | Promise<T>) => RecordedHarness.of(ember(), read).value()

module('Ember | the dovetail-outbox service', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('renders the files, the counts and the progress again after each change', async function () {
    let finish = () => {}
    const { outbox, network } = await configure(
      this.owner,
      (_file, { onProgress }) =>
        new Promise<void>(resolve => {
          onProgress(2)
          finish = resolve
        }),
    )
    network.set('offline')
    const events: string[] = []
    outbox.onSent(file => events.push(`sent ${file.name}`))
    outbox.onBatchDrained(({ batch }) => events.push(`drained ${batch}`))
    await render(
      <template>
        <p data-test-dovetail data-state={{if outbox.online "online" "offline"}}>
          {{#each outbox.files key="id" as |file|}}{{file.name}}
            {{file.state}}
            {{file.loaded}}{{/each}}
          of
          {{outbox.progress}}, sent
          {{outbox.counts.sent}}
        </p>
      </template>,
    )
    const page = DovetailHarness.at(ember(), testId('dovetail'))
    await outbox.add(new File(['1234'], 'a.txt'), { batch: 'b1' })
    await page.state.should.equal('offline')
    await page.text.should.contain('a.txt')
    await page.text.should.contain('waiting')
    network.set('online')
    await page.state.should.equal('online')
    await page.text.should.contain('sending')
    await page.text.should.contain('0.5')
    finish()
    await recorded(() => events).should.deep.equal(['sent a.txt', 'drained b1'])
    await recorded(() => outbox.counts.sent).should.equal(1)
    await recorded(() => outbox.files.length).should.equal(0)
  })

  test('reads the data of a dead file from the IndexedDB of the browser, and retries it', async function () {
    let status = 422
    const { outbox } = await configure(this.owner, async () => {
      if (status) throw Object.assign(new Error('Refused'), { status })
    })
    const [file] = await outbox.add(new File(['hello'], 'a.txt'))
    await recorded(() => outbox.files[0]?.error?.status).should.equal(422)
    await recorded(async () => (await outbox.blob(file!.id))?.text()).should.equal('hello')
    status = 0
    await outbox.retry(file!.id)
    await recorded(() => outbox.sent.length).should.equal(1)
    await recorded(async () => (await outbox.blob(file!.id)) === undefined).should.equal(true)
  })

  test('stops the send and closes its database when it is destroyed', async function () {
    let signal: AbortSignal | undefined
    const { outbox, dbName } = await configure(this.owner, (_file, context) => {
      signal = context.signal
      return new Promise(() => {})
    })
    await outbox.add(new Blob(['1']))
    // The outbox reads the file first, so the sender starts after the state is `sending`.
    await recorded(() => signal?.aborted).should.equal(false)
    destroy(outbox)
    await settled()
    await recorded(() => signal?.aborted).should.equal(true)
    // An open connection blocks the delete of its database.
    const result = await new Promise<string>(resolve => {
      const request = indexedDB.deleteDatabase(dbName)
      request.onblocked = () => resolve('blocked')
      request.onsuccess = () => resolve('deleted')
    })
    await recorded(() => result).should.equal('deleted')
  })
})
