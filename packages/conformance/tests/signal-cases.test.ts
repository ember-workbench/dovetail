import { describe, expect, it } from 'vitest'
import { conformanceCases, runCase, signalCases } from '../src/index.ts'
import type { ConformanceCase, WireClient } from '../src/index.ts'

describe('signalCases', () => {
  const cases = signalCases()

  it('covers the cases of ADR 0033', () => {
    const ids = cases.map(c => c.id)
    for (const id of [
      'signal-relay',
      'signal-not-joined',
      'signal-forbidden',
      'signal-too-large',
      'signal-rate-limited',
      'signal-outside-room',
      'signal-no-target',
      'signal-version-1',
      'signal-from-version-1',
      'welcome-ice-servers',
    ])
      expect(ids).toContain(id)
  })

  it('has ids and rooms that the other cases do not use', () => {
    const other = new Set(conformanceCases().map(c => c.id))
    for (const c of cases) expect(other.has(c.id), c.id).toBe(false)
    expect(new Set(cases.map(c => c.id)).size).toBe(cases.length)
    const owners = new Map<string, string>()
    for (const c of cases)
      for (const step of c.steps) {
        const room = 'send' in step && 'room' in step.send ? step.send.room : undefined
        if (!room) continue
        expect(owners.get(room) ?? c.id, room).toBe(c.id)
        owners.set(room, c.id)
      }
  })
})

describe('runCase with session placeholders', () => {
  it('puts the session of the welcome of a client in place of {{session:<client>}}', async () => {
    const sent: string[] = []
    const wires: Record<string, WireClient> = {}
    const wire = (session: string): WireClient => {
      const queue: unknown[] = []
      return {
        sendText(text) {
          sent.push(text)
          const message = JSON.parse(text) as { type: string }
          if (message.type === 'hello') queue.push({ type: 'welcome', version: 2, session })
          if (message.type === 'signal') queue.push({ type: 'signal', from: 's-A', data: {} })
        },
        async next() {
          return queue.shift()
        },
        close() {},
      }
    }
    const c: ConformanceCase = {
      id: 'x',
      title: 'x',
      steps: [
        { client: 'b', send: { type: 'hello', versions: [2] } },
        { client: 'b', expect: { type: 'welcome' } },
        { send: { type: 'hello', versions: [2] } },
        { expect: { type: 'welcome' } },
        { send: { type: 'signal', id: 'g', room: 'r', to: '{{session:b}}', data: {} } },
        { expect: { type: 'signal', from: '{{session:a}}' } },
      ],
    }
    await runCase(c, async name => (wires[name] = wire(name === 'a' ? 's-A' : 's-B')))
    expect(JSON.parse(sent.at(-1) ?? '')).toMatchObject({ to: 's-B' })
  })
})
