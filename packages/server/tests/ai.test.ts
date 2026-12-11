import { describe, expect, it } from 'vitest'
import type { AiResponseResource, JsonApiDocument } from '@dovetail-ts/protocol'
import { FakeClock } from '../../test-support/src/index.ts'
import { MemoryAiStore, aiResponses } from '../src/index.ts'
import type { AiResponsesOptions, OtelApi, SnapshotProvider } from '../src/index.ts'

const START = Date.parse('2026-12-11T09:00:00.000Z')
type User = { id: string; admin?: boolean }
const USERS: Record<string, User> = {
  u1: { id: 'u1' },
  u2: { id: 'u2' },
  u3: { id: 'u3', admin: true },
}

/** A server that keeps each publish. Tokens are user ids. */
function setup(options: AiResponsesOptions<User> = {}) {
  const clock = new FakeClock(START)
  const feed: { room: string; response: AiResponseResource }[] = []
  const providers: SnapshotProvider<User>[] = []
  let next = 0
  const server = {
    publish(room: string, document: JsonApiDocument) {
      feed.push({ room, response: structuredClone(document.data as AiResponseResource) })
      return 'c1'
    },
    snapshot(provider: SnapshotProvider<User>) {
      providers.push(provider)
      return () => void providers.splice(providers.indexOf(provider), 1)
    },
    authenticate: (token: string | undefined) => Promise.resolve(USERS[token ?? ''] ?? null),
  }
  const ai = aiResponses(server, { clock, id: () => `r${++next}`, ...options })
  const snapshot = async (room: string) =>
    (await Promise.all(providers.map(p => p(room, null))))
      .flatMap(d => d ?? [])
      .map(d => d.data as AiResponseResource)
  /** What each publish says, the oldest first: the seq, the state, and the text or the delta. */
  const sent = () =>
    feed.map(({ response: { attributes: a } }) =>
      a.text === null ? [a.seq, a.state, '+', a.delta] : [a.seq, a.state, '=', a.text],
    )
  const post = (token: string | null, body: unknown, method = 'POST') =>
    ai.fetch(
      new Request('https://app.test/dovetail/ai', {
        method,
        headers: token ? { authorization: `Bearer ${token}` } : {},
        ...(method === 'POST'
          ? { body: typeof body === 'string' ? body : JSON.stringify(body) }
          : {}),
      }),
    )
  return { clock, feed, ai, server, snapshot, sent, post, providers }
}

describe('aiResponses', () => {
  it('publishes the start of a response to the room of the response', () => {
    const { ai, feed } = setup()
    const response = ai.start({ model: 'm1', requester: { id: 'u1' }, metadata: { chat: 'c7' } })
    expect(response.id).toBe('r1')
    expect(feed).toEqual([
      {
        room: 'ai:r1',
        response: {
          type: 'ai-response',
          id: 'r1',
          attributes: {
            state: 'streaming',
            seq: 0,
            text: '',
            delta: null,
            model: 'm1',
            startedAt: '2026-12-11T09:00:00.000Z',
            finishedAt: null,
            error: null,
            stopReason: null,
            usage: null,
            metadata: { chat: 'c7' },
            traceparent: null,
          },
          relationships: { requester: { data: { type: 'user', id: 'u1' } } },
        },
      },
    ])
  })

  it('sends the new text only, at most one message in each interval, and the whole text at the end', () => {
    const { ai, clock, sent } = setup({ throttleMs: 50 })
    const response = ai.start({ rooms: ['chat:7', 'user:u1'] })
    response.append('Hel')
    response.append('lo')
    response.append(',')
    expect(sent().slice(2)).toEqual([
      [1, 'streaming', '+', 'Hel'],
      [1, 'streaming', '+', 'Hel'],
    ])
    clock.tick(49)
    expect(sent()).toHaveLength(4)
    clock.tick(1)
    expect(sent().slice(4)).toEqual([
      [2, 'streaming', '+', 'lo,'],
      [2, 'streaming', '+', 'lo,'],
    ])
    response.append(' Ana')
    response.finish({ stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 4 } })
    expect(sent().slice(6)).toEqual([
      [3, 'done', '=', 'Hello, Ana'],
      [3, 'done', '=', 'Hello, Ana'],
    ])
    expect(response.resource.attributes).toMatchObject({
      state: 'done',
      text: 'Hello, Ana',
      finishedAt: '2026-12-11T09:00:00.050Z',
      stopReason: 'end_turn',
      usage: { inputTokens: 12, outputTokens: 4 },
    })
    // A finished response takes no more text.
    response.append('!')
    response.fail(new Error('late'))
    clock.tick(1000)
    expect(sent()).toHaveLength(8)
  })

  it('keeps the message of an error, and not its stack', () => {
    const { ai, sent } = setup()
    const response = ai.start({})
    response.append('Hel')
    response.fail(new Error('The model is busy'))
    expect(sent().at(-1)).toEqual([2, 'failed', '=', 'Hel'])
    expect(response.resource.attributes.error).toBe('The model is busy')
    expect(response.signal.aborted).toBe(false)
  })

  it('stops a response on cancel, and tells the code that reads the model', async () => {
    const { ai, sent } = setup()
    const response = ai.start({})
    response.append('Hel')
    expect(await ai.cancel('r1')).toBe(true)
    expect(response.signal.aborted).toBe(true)
    expect(sent().at(-1)).toEqual([2, 'cancelled', '=', 'Hel'])
    expect(await ai.cancel('r1')).toBe(false)
    expect(await ai.cancel('none')).toBe(false)
  })

  it('gives the whole text until now to a member that joins later', async () => {
    const { ai, clock, snapshot, providers } = setup({ keepMs: 60_000 })
    const response = ai.start({ rooms: 'chat:7' })
    response.append('Hel')
    response.append('lo')
    expect((await snapshot('chat:7')).map(r => [r.attributes.seq, r.attributes.text])).toEqual([
      [1, 'Hel'],
    ])
    expect(await snapshot('chat:8')).toEqual([])
    response.finish()
    expect((await snapshot('chat:7'))[0]?.attributes).toMatchObject({
      state: 'done',
      text: 'Hello',
    })
    // A finished response stays for a time, for a page that loads again.
    clock.tick(59_999)
    expect(await snapshot('chat:7')).toHaveLength(1)
    clock.tick(1)
    expect(await snapshot('chat:7')).toEqual([])
    ai.stop()
    expect(providers).toEqual([])
  })

  it('stops a response that is too long', () => {
    const { ai, sent } = setup({ maxLength: 5 })
    const response = ai.start({})
    response.append('Hello, Ana')
    expect(sent().at(-1)).toEqual([1, 'done', '=', 'Hello'])
    expect(response.resource.attributes.stopReason).toBe('max_length')
    expect(response.signal.aborted).toBe(true)
  })

  describe('stream', () => {
    async function* words(...parts: string[]) {
      for (const part of parts) yield await Promise.resolve(part)
    }

    it('reads the text of an async iterable, and finishes the response', async () => {
      const { ai, sent } = setup({ throttleMs: 0 })
      const done = await ai.stream({ model: 'm1' }, () => words('Hel', 'lo'))
      expect(done.attributes).toMatchObject({ state: 'done', text: 'Hello', seq: 3 })
      expect(sent().map(entry => entry[1])).toEqual(['streaming', 'streaming', 'streaming', 'done'])
    })

    it('runs a function that writes the text, and takes its result', async () => {
      const { ai } = setup()
      const done = await ai.stream({}, response => {
        response.append('Hi')
        return { stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 1 } }
      })
      expect(done.attributes).toMatchObject({
        state: 'done',
        text: 'Hi',
        stopReason: 'end_turn',
        usage: { inputTokens: 3, outputTokens: 1 },
      })
    })

    it('fails the response when the work throws, and throws the error again', async () => {
      const { ai, sent } = setup()
      const work = ai.stream({}, response => {
        response.append('Hel')
        throw new Error('The model is busy')
      })
      await expect(work).rejects.toThrow('The model is busy')
      expect(sent().at(-1)).toEqual([2, 'failed', '=', 'Hel'])
    })

    it('stops to read the model after a cancel, and does not throw', async () => {
      const { ai } = setup({ throttleMs: 0 })
      let read = 0
      async function* slow() {
        for (const part of ['a', 'b', 'c', 'd']) {
          read++
          yield await Promise.resolve(part)
          if (part === 'b') await ai.cancel('r1')
        }
      }
      const done = await ai.stream({}, () => slow())
      expect(done.attributes).toMatchObject({ state: 'cancelled', text: 'ab' })
      // The cancel came while the model made the third part. The fourth part is never read.
      expect(read).toBe(3)
    })
  })

  describe('with a store that processes share', () => {
    it('stops the response in the process that writes it, at its next message', async () => {
      const store = new MemoryAiStore()
      const writer = setup({ store, throttleMs: 0 })
      const web = setup({ store })
      const response = writer.ai.start({ rooms: 'chat:7' })
      response.append('Hel')
      expect((await web.snapshot('chat:7'))[0]?.attributes.text).toBe('Hel')
      expect(await web.ai.cancel('r1')).toBe(true)
      expect(response.signal.aborted).toBe(false)
      response.append('lo')
      await Promise.resolve()
      expect(response.signal.aborted).toBe(true)
      expect(writer.sent().at(-1)).toEqual([3, 'cancelled', '=', 'Hello'])
      expect((await web.snapshot('chat:7'))[0]?.attributes.state).toBe('cancelled')
    })
  })

  describe('with OpenTelemetry', () => {
    function fakeOtel() {
      const spans: {
        name: string
        attributes: Record<string, unknown>
        ended: boolean
        error?: string
      }[] = []
      const otel: OtelApi = {
        trace: {
          getTracer: () => ({
            startActiveSpan(name, options, _context, run) {
              const span = {
                name,
                attributes: { ...options.attributes },
                ended: false,
              } as (typeof spans)[number]
              spans.push(span)
              return run({
                setAttribute: (key, value) => (span.attributes[key] = value),
                recordException: error => (span.error = error.message),
                setStatus: () => undefined,
                end: () => (span.ended = true),
              })
            },
          }),
        },
        context: { active: () => ({}) },
        propagation: {
          inject: (_context, carrier) => (carrier['traceparent'] = '00-aaaa-bbbb-01'),
          extract: () => ({}),
        },
        SpanStatusCode: { ERROR: 2 },
      }
      return { otel, spans }
    }

    it('makes a span with the names of the GenAI conventions, and never the text', async () => {
      const { otel, spans } = fakeOtel()
      const { ai } = setup({ otel, provider: 'anthropic' })
      const done = await ai.stream({ model: 'm1' }, response => {
        response.append('A secret')
        return { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 2 } }
      })
      expect(done.attributes.traceparent).toBe('00-aaaa-bbbb-01')
      expect(spans).toEqual([
        {
          name: 'chat m1',
          ended: true,
          attributes: {
            'gen_ai.operation.name': 'chat',
            'gen_ai.provider.name': 'anthropic',
            'gen_ai.request.model': 'm1',
            'gen_ai.response.finish_reasons': ['end_turn'],
            'gen_ai.usage.input_tokens': 12,
            'gen_ai.usage.output_tokens': 2,
            'dovetail.ai.id': 'r1',
            'dovetail.ai.state': 'done',
          },
        },
      ])
    })

    it('records the error of a response that fails', async () => {
      const { otel, spans } = fakeOtel()
      const { ai } = setup({ otel })
      await expect(
        ai.stream({}, () => {
          throw new Error('The model is busy')
        }),
      ).rejects.toThrow()
      expect(spans[0]).toMatchObject({ name: 'chat', error: 'The model is busy', ended: true })
      expect(spans[0]?.attributes['dovetail.ai.state']).toBe('failed')
    })
  })

  describe('the HTTP endpoint', () => {
    it('lets the user that asked stop the response', async () => {
      const { ai, post } = setup()
      const response = ai.start({ requester: { id: 'u1' } })
      response.append('Hel')
      const answer = await post('u1', { action: 'cancel', id: 'r1' })
      expect(answer.status).toBe(200)
      expect(answer.headers.get('content-type')).toBe('application/vnd.api+json')
      const body = (await answer.json()) as { data: AiResponseResource }
      expect(body.data.attributes).toMatchObject({ state: 'cancelled', text: 'Hel' })
      expect(response.signal.aborted).toBe(true)
    })

    it('refuses another user, unless the host lets that user cancel', async () => {
      const open = setup({ canCancel: user => user.admin === true })
      open.ai.start({ requester: { id: 'u1' } })
      expect((await open.post('u2', { action: 'cancel', id: 'r1' })).status).toBe(403)
      expect((await open.post('u3', { action: 'cancel', id: 'r1' })).status).toBe(200)
      const closed = setup()
      closed.ai.start({})
      expect((await closed.post('u1', { action: 'cancel', id: 'r1' })).status).toBe(403)
    })

    it('refuses a request that is not valid', async () => {
      const { ai, post } = setup()
      ai.start({ requester: { id: 'u1' } })
      expect((await post(null, { action: 'cancel', id: 'r1' })).status).toBe(401)
      expect((await post('bad', { action: 'cancel', id: 'r1' })).status).toBe(401)
      expect((await post('u1', '{')).status).toBe(400)
      expect((await post('u1', { action: 'more', id: 'r1' })).status).toBe(400)
      expect((await post('u1', { action: 'cancel' })).status).toBe(400)
      expect((await post('u1', { action: 'cancel', id: 'none' })).status).toBe(404)
      expect((await post('u1', { action: 'cancel', id: 'x'.repeat(5000) })).status).toBe(413)
      expect((await post('u1', null, 'GET')).status).toBe(405)
    })
  })
})
