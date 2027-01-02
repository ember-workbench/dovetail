import { expect, it } from 'vitest'
import { ProtocolError, type DocSession } from '@dovetail-ts/core'
import { yjsEngine } from '@dovetail-ts/crdt-yjs'
import { LiveDoc } from '../src/live.ts'

type Refusal = ProtocolError | undefined

/** The part of a session that `LiveDoc` uses. A test sends the refusals. */
class Session {
  refuse: (refusal: Refusal) => void = () => {}

  onSyncChange(): () => void {
    return () => {}
  }

  onRefusalChange(listener: (refusal: Refusal) => void): () => void {
    this.refuse = listener
    return () => {}
  }

  async start(): Promise<void> {}
  async destroy(): Promise<void> {}
}

it('shows the refusal of the session, and its end', async () => {
  const session = new Session()
  const doc = new LiveDoc('note:1', yjsEngine().create(), async () => {
    return session as unknown as DocSession
  })
  await doc.ready
  expect(doc.refusal).toBeUndefined()
  session.refuse(new ProtocolError('forbidden', 'You cannot read this room now.'))
  expect(doc.refusal?.code).toBe('forbidden')
  session.refuse(undefined)
  expect(doc.refusal).toBeUndefined()
  await doc.destroy()
})
