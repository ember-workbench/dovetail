# Streamed AI responses

A streamed AI response shows the text of a model while the model writes it. Your server reads
the stream of your provider, and Dovetail sends the text to each member of a room.

- Each member of the room sees the same text at the same time, in each tab and on each device.
- A member that joins later gets the whole text until now, and then the new text.
- The user that asked can stop the response. Your code then stops the request to the model.
- A response that fails keeps the text until the error, and shows the message of the error.

The module does not call a model, and has no dependency on a provider. Your server keeps the
key of the provider: the browser never has it.

A response is an `ai-response` resource in the [store feed](store-feed.md). Thus it works on each
transport and on each server, with no new message in the protocol.

See it in the [stories](https://ember-workbench.dev/dovetail/stories/): `Dovetail/AiResponse/Live` runs a real server in the page, with a model that is a list of words.

## The response resource

```json
{
  "type": "ai-response",
  "id": "4b1c7f0a-52b1-4f2e-9f0b-0a6a1a6f3c11",
  "attributes": {
    "state": "streaming",
    "seq": 7,
    "text": null,
    "delta": " holds two boards",
    "model": "claude-opus-5-5",
    "startedAt": "2026-12-11T09:00:00.000Z",
    "finishedAt": null,
    "error": null,
    "stopReason": null,
    "usage": null,
    "metadata": { "chat": "7" },
    "traceparent": null
  },
  "relationships": {
    "requester": { "data": { "type": "user", "id": "u1" } }
  }
}
```

- The state is `streaming`, `done`, `failed` or `cancelled`.
- To keep the messages small, a message of a response in work has only the new text, in
  `delta`, and `text` is null. The first message, the last message and the message for a member
  that joins later have the whole text, in `text`, and `delta` is null.
- `seq` is the number of the message: 0 at the start, and one more for each message. A client
  adds a `delta` only when its `seq` is the next one. `mergeAiResponse` of
  `@dovetail-ts/protocol` does that, and `LiveAiResponses` uses it.
- The server sends the new text 20 times each second at most (the option `throttle`). The start
  and the end go out at once.
- You give the rooms of a response. With no room, the response goes to its own room,
  `ai:<id>`. Your `authorize` hook decides who joins a room, as for each other room.
- `metadata` is data of your app, as the id of a conversation. Each member of the room reads
  it.
- `stopReason` and `usage` are what your provider says at the end. A response that is longer
  than `maxLength` (1000000 characters) stops with the `stopReason` `max_length`.
- A finished response stays 5 minutes (the option `keep`) for a member that joins later. Keep
  the text in your database when your app needs it for longer.

Show the text as text, and never as HTML. `<Dovetail::AiResponse>` does that.

## The HTTP endpoint

`POST <path>/ai`, with `Authorization: Bearer <token>` and a JSON body:

```json
{ "action": "cancel", "id": "4b1c7f0a-52b1-4f2e-9f0b-0a6a1a6f3c11" }
```

The answer is 200 with the response in `data`.

- 401: the token is not valid. 403: the user did not ask for this response, and your
  `canCancel` rule does not let the user stop it.
- 404: there is no such response. 400: the request is not valid. 413: the request is too
  large.

The endpoint only stops a response. Your app starts a response in its own code, in the request
that takes the question of the user.

## Rails

`mount Dovetail::Rails.app => "/dovetail"` serves `POST /dovetail/ai`. There is no more setup.
The responses are in `Rails.cache`, so a web process can stop a response that a job writes.

```ruby
class AnswerJob < ApplicationJob
  def perform(chat, user)
    Dovetail::Rails.ai.stream(rooms: "chat:#{chat.id}", model: MODEL, requester: user) do |response|
      stream = Anthropic::Client.new.messages.stream(
        model: MODEL, max_tokens: 64_000, messages: chat.messages_for_model
      )
      stream.text.each { |text| response << text }
      message = stream.accumulated_message
      chat.answers.create!(body: response.text)
      { stop_reason: message.stop_reason, usage: message.usage.to_h }
    end
  end
end
```

- `response << text` adds text. After a cancel it raises `Dovetail::Ai::Cancelled`, and
  `stream` takes that error: the block stops, and the response is `cancelled`.
- The response is `done` at the end of the block. The hash that the block gives sets
  `stopReason` and `usage`. When the block raises another error, the response is `failed`, and
  the error goes on.
- `Dovetail::Rails.ai` also has `start` (a response that your code finishes with `finish`,
  `fail` or `cancel`), `cancel(id)` and `get(id)`.
- `config.ai_cancel = ->(user, response) { user.admin? }` lets a user stop the responses of
  other users.
- `config.ai_throttle`, `config.ai_provider` and `config.ai_store` set the other options.

The sample uses the Anthropic SDK for Ruby. Each provider with a stream of text works in the
same way.

## Django

The ASGI app of `dovetail_django.asgi` serves `POST /dovetail/ai`. There is no more setup. The
responses are in the Django cache.

```python
from anthropic import AsyncAnthropic
from dovetail_django import ai

client = AsyncAnthropic()


async def answer(chat, user):
    async with ai.astream(rooms=f"chat:{chat.pk}", model=MODEL, requester=user) as response:
        async with client.messages.stream(
            model=MODEL, max_tokens=64000, messages=await chat.messages_for_model()
        ) as stream:
            async for text in stream.text_stream:
                await response.append(text)
            message = await stream.get_final_message()
        await response.finish(
            stop_reason=message.stop_reason,
            usage={"input_tokens": message.usage.input_tokens, "output_tokens": message.usage.output_tokens},
        )
```

- `await response.append(text)` adds text. After a cancel it raises `ai.Cancelled`, and the
  `async with` block of the response takes that error. The block of the provider closes on the
  way out, so the request to the model stops.
- The response is `done` at the end of the block, and `failed` when the block raises another
  error.
- `ai.stream(...)` is the same for sync code, as a Celery task: a `with` block, and
  `response.append(text)` with no `await`.
- `ai.cancel(id)` and `ai.get(id)` are for sync code, and `ai.acancel` and `ai.aget` for async
  code.
- `DOVETAIL["AI"]` has the options `CAN_CANCEL` (a function, or its dotted path:
  `(user, response)` gives true when the user can stop the response of another user),
  `PROVIDER`, `THROTTLE`, `KEEP`, `MAX_LENGTH` and `STORE`.

## Node

```ts
import Anthropic from '@anthropic-ai/sdk'
import { aiResponses } from '@dovetail-ts/server'

const client = new Anthropic()
const ai = aiResponses(server, { provider: 'anthropic' })
app.post('/dovetail/ai', c => ai.fetch(c.req.raw)) // Hono

await ai.stream({ rooms: `chat:${chat.id}`, model: MODEL, requester: user }, async response => {
  const stream = client.messages.stream(
    { model: MODEL, max_tokens: 64000, messages },
    // The request to the model stops when the user stops the response.
    { signal: response.signal },
  )
  stream.on('text', text => response.append(text))
  const message = await stream.finalMessage()
  return {
    stopReason: message.stop_reason ?? undefined,
    usage: {
      inputTokens: message.usage.input_tokens,
      outputTokens: message.usage.output_tokens,
    },
  }
})
```

- The work of `stream` can also give an async iterable of text. `stream` then reads it.
- `response.signal` aborts when the response is cancelled or too long. An error of the work
  after a cancel does not fail the response.
- `ai.start(init)` gives a response that your code finishes with `finish`, `fail` or `cancel`.
- `ai.fetch` takes a `Request` and gives a `Response`, so it works in each framework with the
  Fetch API.
- The default store is `MemoryAiStore`, for one process and for tests. With more than one
  process, give an `AiStore` that the processes share (`save`, `load`, `list`, `cancel` and
  `cancelled`). A cancel from another process stops the response at its next message.

## Ember

Tell the service where the endpoint is. Only the Stop button needs it:

```ts
await this.dovetail.configure({
  transport,
  user,
  getToken,
  ai: { url: '/dovetail/ai' },
})
```

```gts
import Component from '@glimmer/component'
import { fn } from '@ember/helper'
import { service } from '@ember/service'
import { AiResponse } from '@dovetail-ts/ember'
import type { DovetailService } from '@dovetail-ts/ember'

export default class ChatAnswers extends Component<{ Args: { chatId: string } }> {
  @service declare dovetail: DovetailService

  answers = this.dovetail.aiResponses(this, `chat:${this.args.chatId}`)

  <template>
    {{#each this.answers.responses key='id' as |response|}}
      <AiResponse @response={{response}} @onCancel={{fn this.answers.cancel response.id}} />
    {{/each}}
  </template>
}
```

`<Dovetail::AiResponse>` shows one response: its text with the line breaks, "Writing…" and a
"Stop" button while the model writes, and the end ("Stopped", or the error).

- With no `@onCancel` there is no Stop button.
- The block form gets the text, for a component of your app that shows Markdown:
  `<AiResponse @response={{response}} as |text|><Markdown @text={{text}} /></AiResponse>`. Your
  component must make the text safe.
- The component is `aria-busy` while the model writes. A hidden live region says the start and
  the end, and not each word.
- `@label` changes the name of the response for a screen reader.

`LiveAiResponses` has the tracked `responses` (the oldest first, each with its whole text),
`streaming` and `error`, and the calls `get(id)`, `cancel(id)`, `dismiss(id)` and
`onFinish(listener)`.

This sample is a test of this guide. It runs a real server in the page:

```gts
const page = inPageServer({
  authenticate: token => (token ? { id: token } : null),
  authorize: () => true,
})
const ai = aiResponses(page.server, { throttleMs: 0 })
const dovetail = await configureDovetail(this.owner, page, {
  getToken: () => 'u1',
  ai: {
    url: '/dovetail/ai',
    // The requests go to the AI endpoint of the server in the page.
    fetch: (url, init) => ai.fetch(new Request(new URL(url, location.href), init)),
  },
})
const live = dovetail.aiResponses(this.owner, 'chat:7')
await render(
  <template>
    {{#each live.responses key='id' as |response|}}
      <AiResponse @response={{response}} @onCancel={{fn live.cancel response.id}} />
    {{/each}}
  </template>,
)

// The server starts a response for the user u1, and the model writes.
const response = ai.start({ rooms: 'chat:7', model: 'my-model', requester: { id: 'u1' } })
response.append('A dovetail joint')
response.append(' holds two boards')
const view = new AiResponseHarness(ember())
await view.state.should.equal('streaming')
await view.content.should.equal('A dovetail joint holds two boards')

// The user clicks Stop. The server stops the response, and `response.signal` aborts, so
// the code that reads the model stops too.
await view.stop()
await view.state.should.equal('cancelled')
await view.note.should.equal('Stopped')
```

## Safety

- The text of a model is not trusted. The component shows it as plain text.
- Each member of the room reads the response, its `model` and its `metadata`. Put no secret in
  them, and give a response only to a room whose members can read the answer.
- The module does not keep the question of the user, and does not send it to the room.
- A provider can refuse a request. The `stopReason` then says so (as `refusal`). Show your own
  message for it.

## OpenTelemetry and Benchdog

The module uses only the OpenTelemetry API, and only when your app has it. Each `stream` is a
span with the name `chat <model>` and the attributes of the OpenTelemetry conventions for
generative AI: `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`,
`gen_ai.response.finish_reasons`, `gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens`.
It also has `dovetail.ai.id` and `dovetail.ai.state`. A span never has the text of a response.
A response keeps the `traceparent` of the code that asked for it.

- Node: give the API to the module, `aiResponses(server, { otel })`, with
  `import * as otel from '@opentelemetry/api'`.
- Rails and Django: no code. The module finds the API when the app has it.

Benchdog Observe reads OpenTelemetry, so it shows these spans with no more code. The module has
no dependency on Benchdog.

## Tests

`AiResponseHarness` of `@dovetail-ts/test-support` reads one response: `state()`, `content()`,
`isStreaming()`, `isBusy()`, `note()`, `error()`, `announcement()`, `label()`, `canStop()` and
`stop()`. Read [Harnesses](../testing/harnesses.md).
