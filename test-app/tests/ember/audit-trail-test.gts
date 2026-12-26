// <Dovetail::AuditTrail>: static events, and a real server with `dovetail.audit()`.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render, settled } from '@ember/test-helpers'
import { tracked } from '@glimmer/tracking'
import { testId } from '@harnessed-ts/core'
import { ember } from '@harnessed-ts/ember'
import { pseudo } from 'msgid'
import { AuditTrail, messages } from '@dovetail-ts/ember'
import type { AuditResource, ResourceIdentifier } from '@dovetail-ts/protocol'
import { auditTrail } from '@dovetail-ts/server/browser'
import { AuditTrailHarness, StringsHarness } from '@dovetail-ts/test-support'
import { EVENTS, NOTE, actorName, event, utcTime } from 'test-app/stories/ember/audit'
import { setupRetries, world } from './world.ts'
import { translatorOf } from '../helpers/translator.ts'

module('Ember | <Dovetail::AuditTrail>', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('shows who did what, when, and the value of each field before and after', async function () {
    await render(
      <template>
        <AuditTrail @events={{EVENTS}} @actorName={{actorName}} @formatTime={{utcTime}} />
      </template>,
    )
    const trail = new AuditTrailHarness(ember())
    await trail.state.should.equal('ready')
    await trail.titles.should.deep.equal([
      'The system archived note 1',
      'Ben Okafor updated note 1',
      'Ana Lima updated note 1',
      'Ana Lima created note 1',
    ])
    await trail.states.should.deep.equal(['ok', 'ok', 'ok', 'ok'])
    const update = trail.event(2)
    await update.time.should.equal('2026-12-11 09:02')
    await update.at.should.equal('2026-12-11T09:02:00.000Z')
    await update.summary.should.equal('After the review')
    await update.changes.should.deep.equal([
      'title: Plan → Plan B',
      'done: false → true',
      'dueOn: empty → 2026-12-24',
    ])
    await trail.event(0).changes.should.deep.equal([])
    await trail.event(0).summary.should.equal(null)
    await trail.event(1).changes.should.deep.equal(['apiToken: [redacted] → [redacted]'])
    await trail.hasMore.should.equal(false)
  })

  test('shows an empty state', async function () {
    const none: AuditResource[] = []
    await render(<template><AuditTrail @events={{none}} /></template>)
    const trail = new AuditTrailHarness(ember())
    await trail.state.should.equal('empty')
    await trail.emptyText.should.equal('No events yet Each change of this record shows here.')
  })

  test('takes the names of the app for actors, records and fields', async function () {
    const targetName = (target: ResourceIdentifier) => `the ${target.type} "Roadmap"`
    const fieldLabel = (field: string) => (field === 'dueOn' ? 'Due date' : field)
    const events = [EVENTS[2]!]
    await render(
      <template>
        <AuditTrail @events={{events}} @targetName={{targetName}} @fieldLabel={{fieldLabel}} />
      </template>,
    )
    const trail = new AuditTrailHarness(ember())
    await trail.titles.should.deep.equal(['u1 updated the note "Roadmap"'])
    await trail.event(0).changes.should.include('Due date: empty → 2026-12-24')
  })

  test('marks an event that does not match its hash', async function () {
    const broken = ['e2']
    await render(<template><AuditTrail @events={{EVENTS}} @broken={{broken}} /></template>)
    const trail = new AuditTrailHarness(ember())
    await trail.states.should.deep.equal(['ok', 'ok', 'broken', 'ok'])
    await trail.event(2).text.should.include('This event does not match its hash')
  })

  test('loads older events on a press', async function () {
    class Source {
      @tracked events = EVENTS.slice(0, 2)
      @tracked hasMore = true
      loadOlder = async () => {
        await Promise.resolve()
        this.events = EVENTS
        this.hasMore = false
      }
    }
    const source = new Source()
    await render(
      <template>
        <AuditTrail
          @events={{source.events}}
          @hasMore={{source.hasMore}}
          @onLoadOlder={{source.loadOlder}}
        />
      </template>,
    )
    const trail = new AuditTrailHarness(ember())
    await trail.titles.should.have.length(2)
    await trail.hasMore.should.equal(true)
    await trail.loadOlder()
    await settled()
    await trail.titles.should.have.length(4)
    await trail.hasMore.should.equal(false)
  })

  test('shows the events of a real server, live, and checks their chain', async function () {
    const w = world()
    const trail = auditTrail(w.server)
    await trail.record({ action: 'created', actor: { type: 'user', id: 'u1' }, target: NOTE })
    const dovetail = await w.configure(this.owner)
    const live = dovetail.audit(this.owner, 'audit:note:1')
    await render(
      <template>
        <AuditTrail @events={{live.events}} @broken={{live.broken}} @actorName={{actorName}} />
      </template>,
    )
    const view = new AuditTrailHarness(ember())
    await view.titles.should.deep.equal(['Ana Lima created note 1'])
    await trail.record({
      action: 'updated',
      actor: { type: 'user', id: 'u2' },
      target: NOTE,
      changes: { title: ['Plan', 'Plan B'], password: ['a', 'b'] },
    })
    await view.titles.should.deep.equal(['Ben Okafor updated note 1', 'Ana Lima created note 1'])
    await view
      .event(0)
      .changes.should.deep.equal(['title: Plan → Plan B', 'password: [redacted] → [redacted]'])
    await live.check()
    await view.states.should.deep.equal(['ok', 'ok'])
    const forged = {
      ...live.events[0]!,
      attributes: { ...live.events[0]!.attributes, action: 'x' },
    }
    live.add([forged])
    await live.check()
    await view.states.should.deep.equal(['broken', 'ok'])
    w.destroy()
  })

  test('each built-in string goes through the translator', async function () {
    this.owner.register('translator:main', pseudo(), { instantiate: false })
    const none: AuditResource[] = []
    const broken = ['e2']
    const events = [...EVENTS, event(5, 'approved')]
    await render(
      <template>
        <div data-test-page>
          <AuditTrail
            @events={{events}}
            @actorName={{actorName}}
            @formatTime={{utcTime}}
            @broken={{broken}}
            @hasMore={{true}}
          />
          <AuditTrail @events={{none}} />
        </div>
      </template>,
    )
    const data = [
      'Ana Lima',
      'Ben Okafor',
      'note 1',
      'archived',
      'updated',
      'created',
      'approved',
      'After the review',
      'apiToken',
      '[redacted]',
      'title',
      'Plan B',
      'Plan',
      'done',
      'false',
      'true',
      'dueOn',
      '2026-12-24',
      '2026-12-11 09:0',
    ]
    await StringsHarness.at(ember(), testId('page'))
      .untranslated(...data)
      .should.eql([])
  })

  test('shows the text of the translator', async function () {
    this.owner.register(
      'translator:main',
      translatorOf({
        [messages.auditTitle.id]: '{actor} a {action} {target}',
        [messages.auditSystem.id]: 'Le système',
        [messages.auditNoValue.id]: 'vide',
      }),
      { instantiate: false },
    )
    await render(<template><AuditTrail @events={{EVENTS}} /></template>)
    const trail = new AuditTrailHarness(ember())
    await trail.event(0).title.should.equal('Le système a archived note 1')
    await trail.event(2).changes.should.include('dueOn: vide → 2026-12-24')
  })
})
