# 0037: Support chat

Date: 2026-12-11. State: accepted.

## Context

The maintainer asked for support chat as a module (ADR 0030): a customer of an app writes to
the support team from the app, an agent answers from an inbox, and the code drops into a Rails,
Django or Node app. The module must use OpenTelemetry and work with Benchdog.

Until now, each module read rooms that the `authorize` hook of the host protected. Support chat
has rooms that only an agent can read, and a host that forgets a rule for them would show each
conversation to each user. Thus the module needs a way to protect its own rooms.

## Decision

- A conversation is a `support-conversation` resource and a message is a `support-message`
  resource, in the store feed. `@dovetail-ts/protocol` has the contract. The wire protocol has
  no new message.
- A customer is a user that the server authenticated. The module has no anonymous visitor, no
  widget for a public site and no email channel. Those need identity, spam and abuse rules that
  are a product of their own.
- A customer has one open conversation. A message of a customer with an open conversation goes
  into it. A message after a closed conversation starts a new one. The client shows the newest
  conversation of the customer.
- The customer reads the own per-user room (`user:<id>`), which only that user can join. An
  agent reads the room `support-inbox` (each conversation) and the room `support:<id>` (the
  messages of one conversation).
- The server core has a new part, the room guard: `server.guard(rule)` in Node, `guard` in Ruby
  and Python. A guard answers true, false or nothing for a user, a room and an action. The
  server asks the guards after the rule of the per-user rooms and before the `authorize` hook of
  the host, and the first answer decides. The module adds a guard for its rooms: only an agent
  joins them, and no client writes to them. Thus the `authorize` hook of the host cannot open
  them, and does not have to know them.
- A room guard adds one async step to each join. This showed a fault in the server core of the
  three languages: a change that the server published while it read the snapshot of a member
  that joins went to the member before the snapshot, and the older snapshot then replaced it.
  Now the server holds the feed messages of that room for that member until the snapshot is
  sent, and sends them after it. The record lock test found the fault.
- The host says who is an agent with one rule (`isAgent`, `support_agent`, `IS_AGENT`). The
  default is that no user is an agent.
- The clients change a conversation through one HTTP endpoint with the actions `start`, `send`,
  `close`, `reopen`, `assign` and `read`. The server sets the author, the role and the time: the
  client sends only a text and an id.
- A user that is not the customer and not an agent gets the answer `404` with the text of a
  conversation that is not there. Thus a user cannot learn which ids are in use.
- The first agent that answers gets the conversation. An agent can take it (`assign`) or give it
  back. A customer and an agent can close a conversation, and only an agent opens it again.
- A conversation has a count of the messages that each side did not read. `read` sets the count
  of the side of the user to 0. The inbox component sends `read` when an agent opens a
  conversation, and the chat component sends it when the user clicks or moves the focus into it.
- "Closed", "opened again" and "assigned" are messages with the role `system` and an `event`.
  The client makes their text, so the translator of the app translates them.
- The module sends no email and no push message. The host gets each message through the
  `onMessage` hook after it is stored, and sends what it wants.
- The module has no typing indicator and no "agent is online" state. Presence (M5) does that
  for a host that wants it.
- Each action is an OpenTelemetry span `support <action>` with the attributes
  `dovetail.support.conversation` and `dovetail.support.role` only: no text of a message and no
  name. Each record has the `traceparent` of the request that made it. The module uses only the
  OpenTelemetry API, and only when the app has it. It has no dependency on Benchdog.
- Rails and Django keep the conversations in two tables of the database of the app, because a
  conversation is a record that the app keeps. Node has a `SupportStore` interface and a memory
  store.
- The client has `dovetail.support(owner)` (`LiveSupport`), `dovetail.supportInbox(owner)`
  (`LiveSupportInbox`), `<Dovetail::SupportChat>` and `<Dovetail::SupportInbox>`.

## Consequences

- The room guard is a change to the server core of the three languages. It is small, and other
  modules with private rooms can use it.
- Two `start` requests of one customer at the same instant can make two open conversations,
  because the store reads and then writes. The client shows the newest one, and an agent sees
  the two in the inbox.
- The counts of the messages that a side did not read are a read and then a write. Two messages
  at the same instant can lose one count. The messages themselves are not lost.
- A member that joins gets the last 200 messages of a conversation, and an agent gets the 200
  conversations with the newest messages. The module has no page of older messages.
- The Node package has only a memory store. A Node host with more than one process gives a
  store of its own.
- A message is plain text of 5000 characters at most. The module has no files and no rich
  text. A file can go through Mortise.
