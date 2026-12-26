// <Dovetail::FieldPresence> and the `presenceField` modifier, with a real presence room.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render } from '@ember/test-helpers'
import { testId } from '@harnessed-ts/core'
import { ember } from '@harnessed-ts/ember'
import { pseudo } from 'msgid'
import { FieldPresence, LivePresence, presenceField } from '@dovetail-ts/ember'
import {
  FieldPresenceHarness,
  PresenceFieldHarness,
  StringsHarness,
} from '@dovetail-ts/test-support'
import { room } from 'test-app/stories/ember/fixtures'
import { ben, setupRetries, world } from './world.ts'

module('Ember | <Dovetail::FieldPresence>', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('shows the other users that are in the field', async function () {
    const presence = room({ field: 'title' }, { field: 'title' }, { field: 'body' }, {})
    await render(
      <template>
        <FieldPresence data-test-title @presence={{presence}} @field="title" />
        <FieldPresence data-test-due @presence={{presence}} @field="due" />
      </template>,
    )
    const title = FieldPresenceHarness.at(ember(), testId('title'))
    await title.state.should.equal('present')
    await title.field.should.equal('title')
    await title.names.should.deep.equal(['Ben Okafor', 'Cy Park'])
    await title.label.should.equal('In this field: Ben Okafor, Cy Park')
    const due = FieldPresenceHarness.at(ember(), testId('due'))
    await due.state.should.equal('empty')
    await due.names.should.deep.equal([])
    await due.label.should.equal('')
  })

  test('follows the focus of a peer, and tells the peers the field of the local user', async function () {
    const w = world()
    const dovetail = await w.configure(this.owner)
    const presence = dovetail.presence(this.owner, 'note:1')
    const peer = w.peer(ben, 'note:1')
    const ofBen = new LivePresence('note:1', peer.presence)
    await render(
      <template>
        <FieldPresence data-test-ana @presence={{presence}} @field="title" />
        <FieldPresence data-test-ben @presence={{ofBen}} @field="title" />
        <input aria-label="Title" {{presenceField presence "title"}} />
      </template>,
    )
    const forAna = FieldPresenceHarness.at(ember(), testId('ana'))
    const forBen = FieldPresenceHarness.at(ember(), testId('ben'))
    await forAna.state.should.equal('empty')
    peer.presence.set({ field: 'title' })
    await forAna.names.should.deep.equal(['Ben'])
    peer.presence.set({ field: null })
    await forAna.state.should.equal('empty')

    const field = new PresenceFieldHarness(ember())
    await field.field.should.equal('title')
    await field.focus()
    await forBen.names.should.deep.equal(['Ana'])
    await field.blur()
    await forBen.state.should.equal('empty')
    w.destroy()
  })

  test('its label goes through the translator', async function () {
    this.owner.register('translator:main', pseudo(), { instantiate: false })
    const presence = room({ field: 'title' })
    await render(
      <template><FieldPresence data-test-page @presence={{presence}} @field="title" /></template>,
    )
    await StringsHarness.at(ember(), testId('page')).untranslated('Ben Okafor').should.eql([])
  })
})
