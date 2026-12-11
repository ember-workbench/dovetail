# 0033: Comments on any record

Date: 2026-12-11. State: accepted.

## Context

The maintainer asked for comments on any record as a module (ADR 0030): threads, mentions and
notifications, on each server and each transport, with code that an app drops in.

## Decision

- A comment is a `comment` resource in the store feed, in the room `comments:<type>:<id>`.
  `@dovetail-ts/protocol` has the contract: `CommentResource`, `commentRoom`, `isComment`,
  `COMMENT_ACTIONS` and the two limits. The wire protocol has no new message.
- A client writes with an HTTP request, as the record locks do (ADR 0032):
  `POST <path>/comments` with an action (`create`, `edit`, `delete`, `resolve` or `reopen`). The
  user comes from the `authenticate` hook, and must be able to write to the comment room (the
  `authorize` hook).
- A member that joins the comment room gets each comment of the record in one snapshot. The
  module has no page of older comments in this version.
- A thread has one level. A reply to a reply goes to the first comment of the thread.
- A delete keeps the comment, with an empty body, so the replies keep their place.
- Only the author changes and deletes a comment. The `canModerate` rule of the host lets other
  users do it. The default refuses each user. Each user that can write can resolve a thread.
- The body is plain text. The component shows it as text. The client gives the ids of the
  mentioned users, and the server notifies each one (`mentioned`), and the author of the thread
  for a reply (`replied`). A notification that fails does not undo the comment.
- A store has three calls (`get`, `save`, `list`). Rails and Django keep the comments in a table
  (`dovetail_comments`): a generator in Rails, and migration 0003 in Django.
- OpenTelemetry: a span for each action with ids only, and `traceparent` on the comment.

## Consequences

- The Rails and Django servers serve `/comments` with no setup but the table. The Node server
  has `comments.fetch`, and the app mounts it.
- The server does not check that a mentioned user can read the record. The notification has the
  first 280 characters of the comment. An app with private records must filter the mentions, or
  set `notify` to false and send its own notifications.
- The server does not check that the target record exists. The `authorize` hook decides.
- A record with thousands of comments sends them all at each join. A later version can add
  pages.
- Two changes of one comment at the same instant: the last write wins.
