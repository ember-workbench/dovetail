---
'@dovetail-ts/protocol': minor
'@dovetail-ts/server': minor
'@dovetail-ts/ember': minor
'@dovetail-ts/test-support': minor
---

Support chat (ADR 0041): a customer writes to the support team from the app, and an agent
answers from an inbox.

- `@dovetail-ts/protocol` has the `support-conversation` and `support-message` resources:
  `isSupportConversation`, `isSupportMessage`, `supportRoom`, `isSupportRoom` and
  `SUPPORT_INBOX_ROOM`.
- `@dovetail-ts/server` has `supportChat(server, { isAgent })`, with `start`, `send`, `close`,
  `reopen`, `assign`, `read` and `fetch` (the HTTP endpoint), the `SupportStore` interface and
  `MemorySupportStore`. It also has room guards: `server.guard(rule)` decides a join or a write
  before the `authorize` hook of the host.
- `@dovetail-ts/ember` has `dovetail.support(owner)` (`LiveSupport`),
  `dovetail.supportInbox(owner)` (`LiveSupportInbox`), `<Dovetail::SupportChat>` and
  `<Dovetail::SupportInbox>`.
- `@dovetail-ts/test-support` has `SupportChatHarness`, `SupportMessageHarness` and
  `SupportInboxHarness`.

The `dovetail` gem, the `dovetail-rails` gem, `dovetail-sync` and `dovetail-django` have the
same support desk and the room guards.

Fix: a change that the server published while it read the snapshot of a member that joins could
be lost under the older snapshot. The server now sends such a change after the snapshot. The
Ruby and Python servers have the same fix.
