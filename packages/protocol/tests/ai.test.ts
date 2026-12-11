import { describe, expect, it } from 'vitest'
import { aiRoom, isAiFinished, isAiResponse, mergeAiResponse } from '../src/index.ts'
import type { AiResponseResource } from '../src/index.ts'

function response(
  seq: number,
  more: Partial<AiResponseResource['attributes']>,
): AiResponseResource {
  return {
    type: 'ai-response',
    id: 'r1',
    attributes: {
      state: 'streaming',
      seq,
      text: null,
      delta: null,
      model: 'm1',
      startedAt: '2026-12-11T09:00:00.000Z',
      finishedAt: null,
      error: null,
      stopReason: null,
      usage: null,
      metadata: {},
      traceparent: null,
      ...more,
    },
    relationships: { requester: { data: null } },
  }
}

describe('the ai-response resource', () => {
  it('has a room for each response', () => {
    expect(aiRoom('r1')).toBe('ai:r1')
    expect(() => aiRoom('')).toThrow('needs a response id')
  })

  it('knows the states that end a response', () => {
    expect(isAiFinished('streaming')).toBe(false)
    expect(['done', 'failed', 'cancelled'].map(s => isAiFinished(s as 'done'))).toEqual([
      true,
      true,
      true,
    ])
  })

  it('knows a response from another resource', () => {
    expect(isAiResponse(response(0, { text: '' }))).toBe(true)
    expect(isAiResponse(response(1, { delta: 'Hi' }))).toBe(true)
    expect(isAiResponse(response(1, {}))).toBe(false)
    expect(isAiResponse({ type: 'job', id: 'r1', attributes: { state: 'done', seq: 0 } })).toBe(
      false,
    )
    expect(
      isAiResponse({
        ...response(0, { text: '' }),
        attributes: { state: 'later', seq: 0, text: '' },
      }),
    ).toBe(false)
  })
})

describe('mergeAiResponse', () => {
  it('takes a message with the whole text, and adds each next delta', () => {
    const start = mergeAiResponse(undefined, response(0, { text: '' }))
    const one = mergeAiResponse(start ?? undefined, response(1, { delta: 'Hel' }))
    const two = mergeAiResponse(one ?? undefined, response(2, { delta: 'lo' }))
    expect(two?.attributes).toMatchObject({ seq: 2, text: 'Hello', delta: null })
    const end = mergeAiResponse(two ?? undefined, response(3, { text: 'Hello.', state: 'done' }))
    expect(end?.attributes).toMatchObject({ seq: 3, text: 'Hello.', state: 'done' })
  })

  it('changes nothing for an older message', () => {
    const current = response(5, { text: 'Hello' })
    expect(mergeAiResponse(current, response(5, { delta: 'lo' }))).toBe(current)
    expect(mergeAiResponse(current, response(3, { text: 'Hel' }))).toBe(current)
    expect(mergeAiResponse(current, response(5, { text: 'Hello!' }))?.attributes.text).toBe(
      'Hello!',
    )
  })

  it('gives null for a delta that is not the next one', () => {
    expect(mergeAiResponse(undefined, response(1, { delta: 'Hel' }))).toBeNull()
    expect(mergeAiResponse(response(1, { text: 'Hel' }), response(3, { delta: '!' }))).toBeNull()
  })
})
