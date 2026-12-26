// <Dovetail::SupportChat> and <Dovetail::SupportInbox> on a real server: a support desk in the
// page keeps the conversations, a customer writes in the chat and an agent answers from the
// inbox.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render } from '@ember/test-helpers'
import { testId } from '@harnessed-ts/core'
import { ember } from '@harnessed-ts/ember'
import { pseudo } from 'msgid'
import { SupportChat, SupportInbox, messages } from '@dovetail-ts/ember'
import { supportChat } from '@dovetail-ts/server/browser'
import { StringsHarness, SupportChatHarness, SupportInboxHarness } from '@dovetail-ts/test-support'
import {
  ANA,
  BEN,
  SAM,
  SupportDemo,
  formatMessageTime,
  formatTime,
} from 'test-app/stories/ember/support'
import { setupRetries, world } from './world.ts'
import { translatorOf } from '../helpers/translator.ts'

const CUSTOMER = testId('customer')
const AGENT = testId('agent')

module('Ember | <Dovetail::SupportChat>', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('a customer starts a conversation, and an agent answers from the inbox', async function () {
    const demo = new SupportDemo()
    await render(
      <template>
        <SupportChat data-test-customer @chat={{demo.ana}} @formatTime={{formatMessageTime}} />
        <SupportInbox
          data-test-agent
          @inbox={{demo.inbox}}
          @formatTime={{formatTime}}
          @formatMessageTime={{formatMessageTime}}
        />
      </template>,
    )
    const chat = SupportChatHarness.at(ember(), CUSTOMER)
    const inbox = SupportInboxHarness.at(ember(), AGENT)
    await chat.state.should.equal('empty')
    await chat.role.should.equal('customer')
    await chat.title.should.equal('Support')
    await chat.assignee.should.equal(null)
    await chat.emptyText.should.equal(
      'How can we help? Write a message. The support team answers here.',
    )
    await chat.fieldLabel.should.equal('Write a message')
    await chat.canClose.should.equal(false)
    await inbox.state.should.equal('empty')
    await inbox.emptyText.should.equal(
      'No conversations The conversations of your customers show here.',
    )

    await chat.write('My export of the orders is empty.')
    await chat.state.should.equal('open')
    await chat.messages.should.deep.equal(['My export of the orders is empty.'])
    await chat.assignee.should.equal('No agent yet')
    await chat.message(0).isMine.should.equal(true)
    await chat.message(0).author.should.equal('Ana Lima')
    await chat.message(0).at.should.match(/^2026-12-11T09:0\d:00\.000Z$/)

    await inbox.state.should.equal('ready')
    await inbox.names.should.deep.equal(['Ana Lima'])
    await inbox.excerpts.should.deep.equal(['My export of the orders is empty.'])
    await inbox
      .summary(0)
      .should.match(/^Ana Lima 1 1 not read My export of the orders is empty\. 2026-12-11 09:0\d$/)
    await inbox.selected.should.equal(-1)
    await inbox.chooseText.should.equal('Choose a conversation to read it.')

    await inbox.select(0)
    await inbox.selected.should.equal(0)
    // The agent read the message, and the customer waits for the answer.
    await inbox.summary(0).should.match(/^Ana Lima Needs an answer My export/)
    await inbox.chat.role.should.equal('agent')
    await inbox.chat.title.should.equal('Ana Lima')
    await inbox.chat.canAssign.should.equal(true)
    await inbox.chat.message(0).isMine.should.equal(false)
    await inbox.chat.write('Which date range did you choose?')
    await chat.messages.should.deep.equal([
      'My export of the orders is empty.',
      'Which date range did you choose?',
    ])
    await chat.roles.should.deep.equal(['customer', 'agent'])
    await chat.assignee.should.equal('With Sam Reyes')
    await inbox.chat.canUnassign.should.equal(true)
    await inbox
      .summary(0)
      .should.match(
        /^Ana Lima Which date range did you choose\? 2026-12-11 09:0\d · With Sam Reyes$/,
      )
    demo.stop()
  })

  test('an agent closes the conversation and opens it again', async function () {
    const demo = new SupportDemo()
    const id = await demo.seed()
    demo.inbox.select(id)
    await render(
      <template>
        <SupportChat data-test-customer @chat={{demo.ana}} @formatTime={{formatMessageTime}} />
        <SupportInbox
          data-test-agent
          @inbox={{demo.inbox}}
          @formatMessageTime={{formatMessageTime}}
        />
      </template>,
    )
    const chat = SupportChatHarness.at(ember(), CUSTOMER)
    const inbox = SupportInboxHarness.at(ember(), AGENT)
    await chat.title.should.equal('Empty export')
    await inbox.chat.canClose.should.equal(true)
    await inbox.chat.close()
    await chat.state.should.equal('closed')
    await chat.roles.should.deep.equal(['customer', 'agent', 'customer', 'system'])
    await chat.message(3).body.should.equal('Sam Reyes closed the conversation')
    await chat.message(3).author.should.equal(null)
    await chat.canReopen.should.equal(false)
    await chat.fieldLabel.should.equal('Write a message to start a new conversation')
    await inbox.states.should.deep.equal(['closed'])
    await inbox.chat.canWrite.should.equal(false)
    await inbox.chat.canReopen.should.equal(true)

    await inbox.chat.reopen()
    await chat.state.should.equal('open')
    await chat.message(4).body.should.equal('Sam Reyes opened the conversation again')
    await inbox.chat.canWrite.should.equal(true)

    await inbox.chat.unassign()
    await chat.assignee.should.equal('No agent yet')
    await inbox.chat.assign()
    await chat.assignee.should.equal('With Sam Reyes')
    await chat.message(5).body.should.equal('Sam Reyes has the conversation now')
    demo.stop()
  })

  test('a message after a closed conversation starts a new one', async function () {
    const demo = new SupportDemo()
    const id = await demo.seed()
    await demo.server.close(id, SAM)
    await render(<template><SupportChat @chat={{demo.ana}} /></template>)
    const chat = new SupportChatHarness(ember())
    await chat.state.should.equal('closed')
    await chat.write('The export is empty again.')
    await chat.state.should.equal('open')
    await chat.messages.should.deep.equal(['The export is empty again.'])
    await chat.title.should.equal('Support')
    demo.stop()
  })

  test('shows the error of a request that failed', async function () {
    const demo = new SupportDemo()
    const ben = demo.customer(BEN)
    const long = 'x'.repeat(5001)
    await render(<template><SupportChat @chat={{ben}} @title="Help" /></template>)
    const chat = new SupportChatHarness(ember())
    await chat.title.should.equal('Help')
    await chat.error.should.equal(null)
    await chat.write(long)
    await chat.error.should.match(/^The support request failed: /)
    await chat.state.should.equal('empty')
    demo.stop()
  })

  test('the service gives the chat of the local user', async function () {
    const w = world({
      server: { authenticate: token => (token === ANA.id ? ANA : null), authorize: () => true },
    })
    const desk = supportChat(w.server, { isAgent: () => false })
    const fetch = (url: string, init?: RequestInit): Promise<Response> =>
      desk.fetch(new Request(new URL(url, 'https://demo.test'), init))
    const dovetail = await w.configure(
      this.owner,
      { id: ANA.id, name: ANA.name, color: '#000' },
      {},
      undefined,
      {
        getToken: () => ANA.id,
        support: { url: '/dovetail/support', fetch },
      },
    )
    const live = dovetail.support(this.owner)
    await render(<template><SupportChat @chat={{live}} /></template>)
    const chat = new SupportChatHarness(ember())
    await chat.write('Hello')
    await chat.messages.should.deep.equal(['Hello'])
    await chat.close()
    await chat.state.should.equal('closed')
    await chat.message(1).body.should.equal('Ana Lima closed the conversation')
    desk.stop()
    w.destroy()
  })

  test('each built-in string goes through the translator', async function () {
    this.owner.register('translator:main', pseudo(), { instantiate: false })
    const demo = new SupportDemo()
    const id = await demo.seedInbox()
    demo.inbox.select(id)
    const empty = new SupportDemo()
    const ben = demo.customer(BEN)
    await render(
      <template>
        <div data-test-page>
          <SupportChat @chat={{demo.ana}} @formatTime={{formatMessageTime}} />
          <SupportChat @chat={{ben}} @formatTime={{formatMessageTime}} />
          <SupportChat @chat={{empty.ana}} />
          <SupportInbox
            @inbox={{demo.inbox}}
            @formatTime={{formatTime}}
            @formatMessageTime={{formatMessageTime}}
          />
          <SupportInbox @inbox={{empty.inbox}} />
        </div>
      </template>,
    )
    await SupportInboxHarness.at(ember(), testId('page')).names.should.have.length(3)
    const data = [
      'My export of the orders is empty. The file has only the header.',
      'Open Settings, then Account. The field is at the top.',
      'Sorry about that. Which date range did you choose?',
      'The invoice of November has the wrong address.',
      'From 1 December to 10 December.',
      'The address is 12 Mill Road.',
      'Can you correct it?',
      '2026-12-11 09:',
      'Empty export',
      'Ben Okafor',
      'Sam Reyes',
      'Ana Lima',
      'Cy Tran',
      '09:',
    ]
    await StringsHarness.at(ember(), testId('page'))
      .untranslated(...data)
      .should.eql([])
    demo.stop()
    empty.stop()
  })

  test('shows the text of the translator', async function () {
    this.owner.register(
      'translator:main',
      translatorOf({
        [messages.supportAssignee.id]: 'Avec {name}',
        [messages.supportSend.id]: 'Envoyer',
        [messages.supportFieldLabel.id]: 'Votre message',
      }),
      { instantiate: false },
    )
    const demo = new SupportDemo()
    await demo.seed()
    await render(<template><SupportChat @chat={{demo.ana}} /></template>)
    const chat = new SupportChatHarness(ember())
    await chat.assignee.should.equal('Avec Sam Reyes')
    await chat.fieldLabel.should.equal('Votre message')
    demo.stop()
  })
})
