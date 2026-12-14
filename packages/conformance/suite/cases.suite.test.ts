// `pnpm conformance`. Milestone M5 adds the runs against the Node server and the Rails gem.
// Until then, the suite checks that each case is a valid script of the protocol: each message
// that a case sends passes parseMessage, and each step that a case expects names a server type.
import { describe, expect, it } from 'vitest'
import { SERVER_TYPES, parseMessage } from '@dovetail-ts/protocol'
import { conformanceCases, signalCases } from '../src/index.ts'

describe('conformance cases', () => {
  for (const c of [...conformanceCases(), ...signalCases()]) {
    it(`${c.id}: ${c.title}`, () => {
      for (const step of c.steps) {
        if ('send' in step)
          expect(parseMessage(step.send, { from: 'client' })).toEqual({
            ok: true,
            message: step.send,
          })
        if ('sendRaw' in step) expect(parseMessage(step.sendRaw, { from: 'client' }).ok).toBe(false)
        if ('expect' in step) expect(SERVER_TYPES).toContain(step.expect.type)
      }
    })
  }
})
