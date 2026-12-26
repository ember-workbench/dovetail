# 0038: Streamed AI responses

Date: 2026-12-11. State: accepted.

## Context

The maintainer asked for streamed AI responses as a module (ADR 0034): the text of a model goes
to each member of a room while the model writes it, on each server and each transport, with
code that an app drops in. The module must use OpenTelemetry and work with Benchdog.

## Decision

- A response is an `ai-response` resource in the store feed. `@dovetail-ts/protocol` has the
  contract: `AiResponseResource`, `aiRoom`, `isAiResponse`, `isAiFinished` and
  `mergeAiResponse`. The wire protocol has no new message.
- The module calls no model and has no dependency on a provider. The code of the app reads the
  stream of its provider, and gives each piece of text to the response. The key of the provider
  stays on the server.
- A message of a response in work has only the new text (`delta`), so a long response does not
  send its whole text many times. The first message, the last message and the snapshot for a
  member that joins later have the whole text (`text`). Each message has a `seq`. A client adds
  a `delta` only when its `seq` is the next one, keeps a message that comes too early, and
  drops an old one. `mergeAiResponse` is that rule, for each client.
- The server sends the new text of one response 20 times each second at most (`throttle`). The
  start and the end go out at once.
- The app gives the rooms of a response. The default is the room `ai:<id>`. The `authorize`
  hook decides who joins, as for each room.
- A client stops a response with an HTTP request, as the record locks do (ADR 0036):
  `POST <path>/ai` with the action `cancel`. Only the user that asked can stop a response. The
  `canCancel` rule of the host lets other users do it. The endpoint does not start a response:
  the app does that in its own request, where it checks the question and the cost.
- A cancel tells the code that reads the model: an `AbortSignal` in Node, and an error from
  `append` in Ruby and Python (`Cancelled`), which `stream` takes.
- With more than one process, the store is shared (Rails cache, Django cache). A cancel from
  another process is a mark in the store, and the process that writes sees it at its next
  message.
- A response has a maximum length (1000000 characters). A longer one stops with the
  `stopReason` `max_length`.
- A finished response stays 5 minutes for a member that joins later. The module is not the
  store of a conversation: the app keeps the text that it needs.
- The component shows the text as plain text. The block form gives the text to a component of
  the app.
- OpenTelemetry: `stream` makes a span with the name `chat <model>` and the attributes of the
  conventions for generative AI (`gen_ai.*`), with ids, the state and the token numbers only.
  The response has the `traceparent`.

## Consequences

- The Rails and Django servers serve `/ai` with no setup. The Node server has `ai.fetch`, and
  the app mounts it.
- A message in the feed log of a room has only a `delta`. A client that resumes from a cursor
  in the middle of a response can miss the start. It keeps the early messages, and gets the
  whole text with the last message. A reset join gets the snapshot with the whole text.
- The cache stores write the whole text at each message, so a very long response costs more
  cache writes. The throttle limits them.
- A cancel from another process waits for the next piece of text of the model. A model that is
  silent for a long time stops later.
- The module does not show the reasoning of a model, tool calls or images. It sends text.
- The names of the `gen_ai.*` attributes follow conventions that can change.
