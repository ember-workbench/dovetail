---
'@dovetail-ts/protocol': minor
'@dovetail-ts/server': minor
'@dovetail-ts/ember': minor
'@dovetail-ts/test-support': minor
---

Comments on any record (ADR 0037): threads, replies, mentions with notifications, and resolved
threads.

- `@dovetail-ts/protocol` has the `comment` resource: `CommentResource`, `commentRoom`,
  `isComment`, `COMMENT_ACTIONS`, `COMMENT_MAX_BODY` and `COMMENT_MAX_MENTIONS`.
- `@dovetail-ts/server` has `recordComments(server)`, with `create`, `edit`, `remove`,
  `resolve`, `reopen`, `list` and `fetch` (the HTTP endpoint), the `CommentStore` interface,
  `MemoryCommentStore` and `CommentError`.
- `@dovetail-ts/ember` has `dovetail.comments(owner, target)` (`LiveComments`),
  `<Dovetail::Comments>` and `mentionsIn`.
- `@dovetail-ts/test-support` has `CommentsHarness`, `CommentThreadHarness` and
  `CommentHarness`.

The `dovetail` gem has `Dovetail::Comments::Board` and `Dovetail::CommentsApp`. The
`dovetail-rails` gem has `Dovetail::Rails.comments`, the `dovetail:comments` generator and the
`/comments` route of `Dovetail::Rails.app`. `dovetail-sync` has `dovetail_sync.comments` and the
`/comments` route of `DovetailASGI`, and `dovetail-django` has `dovetail_django.comments` and
migration 0003.
