// The state that the UI of the file outbox shows. These are plain functions of the stored files.
import type { OutboxFile } from './outbox-db'

/** A file of the list, with what the outbox does with it. */
export interface OutboxEntry extends OutboxFile {
  /** `waiting` also covers a file that waits for its backoff. */
  state: 'waiting' | 'sending' | 'dead'
  /** The bytes that the sender sent in this attempt. */
  loaded: number
}

/** The record of a file that the sender sent. It is in memory only, until the page reloads. */
export type SentFile = Pick<OutboxFile, 'id' | 'batch' | 'name' | 'type' | 'size' | 'meta'>

/** The file that the leader tab sends now. */
export interface ActiveSend {
  id: string
  loaded: number
}

/** The state that the UI shows. It does not depend on a framework: wrap it to make it reactive. */
export interface OutboxState {
  /** True when the device is online. */
  online: boolean
  /** True when this tab sends the files. */
  leader: boolean
  /** The files in the outbox, of all tabs, in order. */
  files: readonly OutboxEntry[]
  /** The files that were sent after this page loaded, in order. */
  sent: readonly SentFile[]
  counts: { waiting: number; sending: number; dead: number; sent: number }
  /**
   * The progress of the batches that still have a file to send, from 0 to 1, by size. It does not
   * count the dead files. It is 1 when no file waits.
   */
  progress: number
}

export function sentFile({ id, batch, name, type, size, meta }: OutboxFile): SentFile {
  return { id, batch, name, type, size, ...(meta ? { meta } : {}) }
}

/** The files with their state, from the stored files and the send in progress. */
export function entriesOf(files: readonly OutboxFile[], active?: ActiveSend): OutboxEntry[] {
  return files.map(file => {
    if (file.error) return { ...file, state: 'dead', loaded: 0 }
    if (file.id === active?.id) return { ...file, state: 'sending', loaded: active.loaded }
    return { ...file, state: 'waiting', loaded: 0 }
  })
}

export function countsOf(files: readonly OutboxEntry[], sent: number): OutboxState['counts'] {
  const count = (state: OutboxEntry['state']) => files.filter(file => file.state === state).length
  return { waiting: count('waiting'), sending: count('sending'), dead: count('dead'), sent }
}

export function progressOf(files: readonly OutboxEntry[], sent: readonly SentFile[]): number {
  const open = files.filter(file => file.state !== 'dead')
  if (open.length === 0) return 1
  const batches = new Set(open.map(file => file.batch))
  const sum = (sizes: number[]) => sizes.reduce((a, b) => a + b, 0)
  const done = sum(sent.filter(file => batches.has(file.batch)).map(file => file.size))
  const total = done + sum(open.map(file => file.size))
  return total === 0 ? 0 : (done + sum(open.map(file => file.loaded))) / total
}
