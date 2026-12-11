# Support chat

A customer of your app has a question. Support chat lets the customer write to your support
team from the app, and lets an agent answer from an inbox. Each side sees each message when it
is sent, on each device.

A conversation is a `support-conversation` resource and a message is a `support-message`
resource in the [store feed](store-feed.md). Thus the chat needs no new message of the protocol,
and it works on each transport and on each server. The server side is a support desk with one
HTTP endpoint. The client side is `dovetail.support()`, `dovetail.supportInbox()` and two
components.

See it in the [stories](https://ember-workbench.dev/dovetail/stories/): `Dovetail/SupportChat/Live` runs a real server in the page, with the
customer and the agent side by side.

## Who sees what

- A customer is a user that your server authenticated. The chat has no anonymous visitor.
- A customer reads the own per-user room (`user:<id>`). Only that user can join it.
- An agent reads the room `support-inbox`, which has each conversation, and the room
  `support:<id>`, which has the messages of one conversation.
- The desk protects these rooms with a [room guard](auth-hooks.md): only an agent joins them,
  and no client writes to them. Your `authorize` hook does not have to know them.
- You say who is an agent with one rule. The default is that no user is an agent.

## The rules of a conversation

- A customer has one open conversation. A message of a customer with an open conversation goes
  into it. A message after a closed conversation starts a new one.
- The first agent that answers gets the conversation. An agent can also take a conversation
  ("Assign to me") or give it back ("Unassign").
- A customer and an agent can close a conversation. Only an agent can open it again.
- A conversation counts the messages that each side did not read. The count of a side goes when
  that side reads the conversation.
- A message is plain text of 5000 characters at most.
- A user that is not the customer and not an agent gets the answer `404`, the same answer as
  for a conversation that is not there.

## Rails

```sh
bin/rails generate dovetail:support
bin/rails db:migrate
```

```ruby
# config/initializers/dovetail.rb
Dovetail::Rails.configure do |config|
  config.support_agent = ->(user) { user.staff? }
end
```

That is all. The Dovetail app that you mounted has the endpoint (`/dovetail/support` when the
app is at `/dovetail`), and the conversations are in two tables of your database.

- Set `support_agent` in the initializer, so the desk is ready when the server starts.
- `Dovetail::Rails.support` is the desk for your code: `start(customer:, body:, subject:)`,
  `send_message(conversation_id:, author:, body:)`, `close(id, user)`, `reopen(id, user)`,
  `assign(id, agent, to:)` and `read(id, user)`.
- `config.support_on_message = ->(message, conversation) { ... }` gets each message after it is
  stored. Use it to send an email to a customer that is away.
- `config.support_store` sets another store.

Without Rails, use `Dovetail::Support::Desk.new(server, agent: ...)` and the Rack app
`Dovetail::SupportApp.new(desk)`.

## Django

```sh
python manage.py migrate
```

```python
# settings.py
DOVETAIL = {
    # …
    "SUPPORT": {"IS_AGENT": lambda user: user.is_staff},
}
```

That is all. The Dovetail ASGI app has the endpoint (`/dovetail/support`), and the
conversations are in two tables of your database.

- The `SUPPORT` key turns the chat on. Without it, the endpoint is not there.
- `dovetail_django.support` is the desk for your code. `start`, `send`, `close`, `reopen`,
  `assign` and `read` are for sync code. `astart`, `asend`, `aclose`, `areopen`, `aassign` and
  `aread` are for async code.
- `DOVETAIL["SUPPORT"]` also has `ON_MESSAGE` (gets each message after it is stored), `NAME_OF`,
  `STORE`, `HISTORY` and `INBOX_SIZE`. A hook is a function or a dotted path.
- The default name of a user is its `name` attribute. The `User` model of Django has no `name`,
  so set `NAME_OF`, as `lambda user: user.get_full_name()`.

Without Django, use `dovetail_sync.support.Desk(server, is_agent=...)` and
`DovetailASGI(server, support=desk)`.

## Node

```ts
import { supportChat } from '@dovetail-ts/server'

const support = supportChat(server, { isAgent: user => user.staff === true })

app.post('/dovetail/support', c => support.fetch(c.req.raw))
```

- `support.fetch(request)` is the endpoint. It reads the bearer token with the `authenticate`
  hook of the server.
- `support.start({ customer, body, subject })`, `support.send({ conversationId, author, body })`,
  `support.close(id, user)`, `support.reopen(id, user)`, `support.assign(id, agent, assignee)`
  and `support.read(id, user)` do the same work from your code.
- `onMessage(message, conversation)` gets each message after it is stored. Use it to send an
  email to a customer that is away. The desk sends no email and no push message.
- The options: `isAgent`, `nameOf`, `onMessage`, `store`, `history` (200), `inboxSize` (200),
  `otel`.
- The store is in memory by default. With more than one process, give a `store` that the
  processes share. A store has `conversation`, `saveConversation`, `latest`, `inbox`,
  `addMessage` and `messages`.

## The endpoint

The clients send each change as a `POST` with a JSON body and the bearer token of the user:

| `action` | Other fields                            | Who                  |
| -------- | --------------------------------------- | -------------------- |
| `start`  | `body`, `subject` (optional)            | A customer           |
| `send`   | `conversationId`, `body`                | The customer, agents |
| `close`  | `conversationId`                        | The customer, agents |
| `reopen` | `conversationId`                        | Agents               |
| `assign` | `conversationId`, `assignee` (optional) | Agents               |
| `read`   | `conversationId`                        | The customer, agents |

The server sets the author, the role and the time. `assign` gives the conversation to the agent
that asks. With `"assignee": null`, it gives the conversation back. The answers of an error are
`400` (a body that the endpoint cannot read), `401`, `403`, `404`, `405` (not a `POST`), `413` (a
body of more than 32 KB) and `422`.

## Show the chat in Ember

Give the URL of the endpoint to `configure()`:

```ts
await this.dovetail.configure({
  // …
  support: { url: '/dovetail/support' },
})
```

The chat of a customer:

```gts
import Component from '@glimmer/component'
import { service } from '@ember/service'
import { SupportChat } from '@dovetail-ts/ember'
import type { DovetailService } from '@dovetail-ts/ember'

export default class HelpPanel extends Component {
  @service('dovetail') declare dovetail: DovetailService

  chat = this.dovetail.support(this)

  <template><SupportChat @chat={{this.chat}} /></template>
}
```

The inbox of an agent:

```gts
import Component from '@glimmer/component'
import { service } from '@ember/service'
import { SupportInbox } from '@dovetail-ts/ember'
import type { DovetailService } from '@dovetail-ts/ember'

export default class SupportDesk extends Component {
  @service('dovetail') declare dovetail: DovetailService

  inbox = this.dovetail.supportInbox(this)

  <template><SupportInbox @inbox={{this.inbox}} /></template>
}
```

- `LiveSupport` has `conversation`, `messages`, `unread`, `isOpen`, `pending` and `error`
  (tracked), and `send(text)`, `close()`, `reopen()`, `assign()`, `unassign()` and `read()`.
  Use `unread` for a badge on the button that opens the chat.
- `LiveSupportInbox` has `conversations`, `open`, `closed`, `unread` and `selected` (tracked),
  and `select(id)`.

The support records do not go into the WarpDrive store. But when the sync client subscribes to
the per-user room (`dovetail.subscribe`), the store sink gets them too. Give the store a schema
for `support-conversation` and `support-message`, or let the sink ignore the two types.

## The components

`<Dovetail::SupportChat>` shows one conversation: the messages, a field, and the actions of the
side of the user. `<Dovetail::SupportInbox>` shows the list of conversations, and the chat of
the one that the agent opened.

| Argument             | On             | What it does                                                       |
| -------------------- | -------------- | ------------------------------------------------------------------ |
| `@chat`              | `SupportChat`  | The conversation: `dovetail.support(this)`, or `inbox.selected`.   |
| `@title`             | `SupportChat`  | The title. Default: the subject of the conversation, or "Support". |
| `@formatTime`        | Both           | Gives the text of a time. It gets an ISO 8601 date-time.           |
| `@inbox`             | `SupportInbox` | The inbox: `dovetail.supportInbox(this)`.                          |
| `@formatMessageTime` | `SupportInbox` | The `@formatTime` of the chat in the inbox.                        |

- Enter sends the message, and Shift+Enter makes a new line.
- The messages are a log (`role="log"`), so a screen reader says each new message.
- The message of the local user is at the end of the line, and each message has the name of its
  author. Thus the side of a message does not come from a color only.
- A conversation in the inbox shows the number of messages that no agent read. When the agents
  read all the messages and the customer wrote the last one, it shows "Needs an answer".
- When an agent opens a conversation in the inbox, the agents read it. In the chat of a
  customer, a click or the focus in the chat reads it.
- A closed conversation shows a "Closed" badge. The customer can write again, which starts a
  new conversation.
- On a narrow screen, the list of the inbox is above the chat.
- Each string goes through the translator of the app (`translator:main`). The ids start with
  `dovetail.support.` and `dovetail.support-inbox.`.

## Test with the harnesses

`SupportChatHarness`, `SupportMessageHarness` and `SupportInboxHarness` of
`@dovetail-ts/test-support` read the components. This test runs a real server in the page (see
[Harnesses](../testing/harnesses.md) for `configureDovetail`):

```ts
const people = { u1: { id: 'u1', name: 'Ana' }, a1: { id: 'a1', name: 'Sam' } }
const page = inPageServer({
  authenticate: token => (token === 'u1' || token === 'a1' ? people[token] : null),
  authorize: () => true,
})
const desk = supportChat(page.server, { isAgent: user => user.id === 'a1' })
const dovetail = await configureDovetail(this.owner, page, {
  getToken: () => 'u1',
  support: {
    url: '/dovetail/support',
    // The requests go to the support endpoint of the server in the page.
    fetch: (url, init) => desk.fetch(new Request(new URL(url, location.href), init)),
  },
})
const live = dovetail.support(this.owner)
await render(<template><SupportChat @chat={{live}} /></template>)
const chat = new SupportChatHarness(ember())
await chat.state.should.equal('empty')

const ana = people.u1
const { conversation } = await desk.start({ customer: ana, body: 'My export is empty.' })
await chat.messages.should.eql(['My export is empty.'])
await chat.assignee.should.equal('No agent yet')

const sam = people.a1
await desk.send({ conversationId: conversation.id, author: sam, body: 'Which dates?' })
await chat.assignee.should.equal('With Sam')
await chat.write('From 1 December to 10 December.')
await chat.roles.should.eql(['customer', 'agent', 'customer'])

await desk.close(conversation.id, sam)
await chat.state.should.equal('closed')
```

## OpenTelemetry and Benchdog

- Each action of the desk is a span `support <action>`, as `support send`, with two
  attributes: `dovetail.support.conversation` (the id) and `dovetail.support.role` (`customer`
  or `agent`). A span has no text of a message and no name of a person.
- Each conversation and each message has the `traceparent` of the request that made it. Thus a
  trace in Benchdog Observe goes from the request of the customer to the message that the agent
  sees.
- Each desk uses only the OpenTelemetry API, and only when your app has it. With no
  OpenTelemetry, a desk does the same work with no span. No desk has a dependency on Benchdog.

In Node, give the API to the desk. In Rails and Django, the desk finds it:

```ts
import * as otel from '@opentelemetry/api'

const support = supportChat(server, { isAgent, otel })
```

A Benchdog flag can turn the chat on for some customers: check the flag in your code before you
render the chat.

## What the chat does not do

- It has no anonymous visitors and no widget for a public site.
- It sends no email and no push message: use the hook that gets each message.
- It has no typing indicator. [Presence](presence.md) can show who is in a room.
- It has no files. A message is plain text.
- A member that joins gets the last 200 messages of a conversation. It has no page of older
  messages.
