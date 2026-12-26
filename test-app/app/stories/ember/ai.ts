// The data of the AI response stories and render tests: plain `ai-response` resources, and a
// live in-page server with a model that is not real.
import { Connection } from '@dovetail-ts/core'
import { LiveAiResponses } from '@dovetail-ts/ember'
import type { AiResponseAttributes, AiResponseResource } from '@dovetail-ts/protocol'
import { aiResponses, inPageServer } from '@dovetail-ts/server/browser'
import type { AiResponseHandle } from '@dovetail-ts/server/browser'

const minute = (m: number) => new Date(Date.UTC(2026, 11, 11, 9, m)).toISOString()

/** An `ai-response` resource. The default is a response with no text yet. */
export function response(
  id: string,
  attributes: Partial<AiResponseAttributes> = {},
): AiResponseResource {
  return {
    type: 'ai-response',
    id,
    attributes: {
      state: 'streaming',
      seq: 0,
      text: '',
      delta: null,
      model: 'demo-model',
      startedAt: minute(0),
      finishedAt: null,
      error: null,
      stopReason: null,
      usage: null,
      metadata: {},
      traceparent: null,
      ...attributes,
    },
    relationships: { requester: { data: { type: 'user', id: 'ana' } } },
  }
}

export const ANSWER =
  'A dovetail joint holds two boards at a corner.\n\nThe pins of one board go between the tails of the other, so the joint cannot pull apart.'

export const streaming = response('r1', { seq: 4, text: 'A dovetail joint holds two' })
export const done = response('r2', {
  state: 'done',
  seq: 9,
  text: ANSWER,
  finishedAt: minute(1),
  stopReason: 'end_turn',
  usage: { inputTokens: 12, outputTokens: 31 },
})
export const failed = response('r3', {
  state: 'failed',
  seq: 5,
  text: 'A dovetail joint',
  finishedAt: minute(1),
  error: 'The model is busy. Try again.',
})
export const cancelled = response('r4', {
  state: 'cancelled',
  seq: 5,
  text: 'A dovetail joint holds',
  finishedAt: minute(1),
})
export const tooLong = response('r5', {
  state: 'done',
  seq: 7,
  text: 'A dovetail joint holds two boards at',
  finishedAt: minute(1),
  stopReason: 'max_length',
})

/** The room of the live demo. */
export const ROOM = 'chat:demo'
const USER = { id: 'ana' }

/**
 * An in-page server with AI responses, and the live responses of one room on a client
 * connection. The model is a list of words: `step` writes the next word of each response in
 * work, so a story needs no timer and no provider.
 */
export class AiDemo {
  readonly page = inPageServer<{ id: string }>({
    authenticate: token => (token === USER.id ? USER : null),
  })
  readonly ai = aiResponses(this.page.server, { throttleMs: 0 })
  readonly connection = new Connection({
    transport: () => this.page.connect(),
    getToken: () => USER.id,
  })
  readonly live = new LiveAiResponses(this.connection, ROOM, {
    url: '/dovetail/ai',
    getToken: () => USER.id,
    // The requests of the Stop button go to the endpoint of the in-page server.
    fetch: (url, init) => this.ai.fetch(new Request(new URL(url, 'https://demo.test'), init)),
  })
  #inWork: { handle: AiResponseHandle; words: string[] }[] = []
  #count = 0

  constructor() {
    // The state of a connection is tracked, so it connects after the render that made it.
    void Promise.resolve().then(() => this.connection.connect())
  }

  /** Starts a response: the model will write `answer`, one word for each step. */
  ask = (answer = ANSWER): AiResponseHandle => {
    const handle = this.ai.start({
      id: `demo-${++this.#count}`,
      rooms: ROOM,
      model: 'demo-model',
      requester: USER,
    })
    this.#inWork.push({ handle, words: answer.match(/\s*\S+/g) ?? [] })
    return handle
  }

  /** Writes the next word of each response in work. A response with each word written is done. */
  step = (): void => {
    for (const work of [...this.#inWork]) {
      if (work.handle.signal.aborted) {
        this.#drop(work.handle.id)
        continue
      }
      const word = work.words.shift()
      if (word !== undefined) work.handle.append(word)
      if (work.words.length > 0) continue
      work.handle.finish({ stopReason: 'end_turn' })
      this.#drop(work.handle.id)
    }
  }

  /** Writes each word that is left. */
  finish = (): void => {
    while (this.#inWork.length > 0) this.step()
  }

  /** Fails the oldest response in work. */
  fail = (): void => {
    this.#inWork.shift()?.handle.fail(new Error('The model is busy. Try again.'))
  }

  stop(): void {
    this.live.destroy()
    this.ai.stop()
    this.connection.close()
  }

  #drop(id: string): void {
    this.#inWork = this.#inWork.filter(other => other.handle.id !== id)
  }
}
