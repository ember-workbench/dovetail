// The IndexedDB database of the file outbox (ADR 0044). It is a database of its own, so the
// database of the write queue keeps its version. The blobs have their own store, so a read of the
// list does not load them.
import { openDB } from 'idb'
import type { DBSchema, IDBPDatabase, IDBPObjectStore } from 'idb'

/** Why a file is dead. */
export interface OutboxFileError {
  /** The HTTP status that the sender gave. */
  status?: number
  message: string
}

/** A file in the outbox, without its data. */
export interface OutboxFile {
  /** The id of the file. It stays the same for each send, so the server can see a resend. */
  id: string
  /** The order of the files. */
  seq: number
  /** The id of the batch: the files that the app shows as one group. */
  batch: string
  name: string
  /** The MIME type. */
  type: string
  /** The size in bytes. */
  size: number
  /** The number of sends that failed. A retry of a dead file sets it to 0. */
  attempts: number
  /** The data of the app, for example the id of the record that the file belongs to. */
  meta?: Record<string, unknown>
  /** Set when the file is dead. */
  error?: OutboxFileError
}

export interface OutboxSchema extends DBSchema {
  files: { key: string; value: OutboxFile; indexes: { seq: number; batch: string } }
  blobs: { key: string; value: Blob }
}

export type OutboxDB = IDBPDatabase<OutboxSchema>

/** Opens (and makes, the first time) the outbox database `name`. */
export function openOutboxDB(name = 'dovetail-outbox'): Promise<OutboxDB> {
  return openDB<OutboxSchema>(name, 1, {
    upgrade(db) {
      const files = db.createObjectStore('files', { keyPath: 'id' })
      files.createIndex('seq', 'seq')
      files.createIndex('batch', 'batch')
      db.createObjectStore('blobs')
    },
  })
}

/** The storage of the browser is full, so the outbox did not save the files. */
export class OutboxQuotaError extends Error {
  override name = 'OutboxQuotaError'

  constructor(cause: unknown) {
    super('The storage is full: the file was not saved.', { cause })
  }
}

type StoreNames = ('files' | 'blobs')[]
type Files = IDBPObjectStore<OutboxSchema, StoreNames, 'files', 'readwrite'>
type Blobs = IDBPObjectStore<OutboxSchema, StoreNames, 'blobs', 'readwrite'>

const isQuota = (error: unknown) =>
  (error as { name?: unknown } | undefined)?.name === 'QuotaExceededError'

/** The files in IndexedDB. Each method is one transaction: it changes all or nothing. */
export class OutboxStore {
  readonly #db: OutboxDB

  constructor(db: OutboxDB) {
    this.#db = db
  }

  /** The files, in order. */
  list(): Promise<OutboxFile[]> {
    return this.#db.getAllFromIndex('files', 'seq')
  }

  blob(id: string): Promise<Blob | undefined> {
    return this.#db.get('blobs', id)
  }

  /** Adds the files at the end. Rejects with an `OutboxQuotaError` when the storage is full. */
  add(items: { file: Omit<OutboxFile, 'seq'>; blob: Blob }[]): Promise<OutboxFile[]> {
    return this.#write(async (files, blobs) => {
      const last = await files.index('seq').openKeyCursor(null, 'prev')
      let seq = last?.key ?? 0
      const added: OutboxFile[] = []
      for (const { file, blob } of items) {
        const stored = { ...file, seq: ++seq }
        await files.put(stored)
        await blobs.put(blob, file.id)
        added.push(stored)
      }
      return added
    })
  }

  /**
   * Removes a file and its blob. `drained` is true when it was the last file of its batch. Gives
   * undefined when the file is not there, so only one caller sees the end of a batch.
   */
  remove(id: string): Promise<{ file: OutboxFile; drained: boolean } | undefined> {
    return this.#write(async (files, blobs) => {
      const file = await files.get(id)
      if (!file) return undefined
      await files.delete(id)
      await blobs.delete(id)
      return { file, drained: (await files.index('batch').count(file.batch)) === 0 }
    })
  }

  /** Changes a file. Gives the new file, or undefined when it is not there. */
  update(id: string, change: (file: OutboxFile) => OutboxFile): Promise<OutboxFile | undefined> {
    return this.#write(async files => {
      const file = await files.get(id)
      if (!file) return undefined
      const changed = change(file)
      await files.put(changed)
      return changed
    })
  }

  async #write<T>(work: (files: Files, blobs: Blobs) => Promise<T>): Promise<T> {
    const names: StoreNames = ['files', 'blobs']
    const tx = this.#db.transaction(names, 'readwrite')
    const failure = tx.done.then(
      () => undefined,
      (error: unknown) => error,
    )
    try {
      const result = await work(tx.objectStore('files'), tx.objectStore('blobs'))
      await tx.done
      return result
    } catch (error) {
      try {
        tx.abort()
      } catch {
        // The browser aborted the transaction.
      }
      // A full storage can fail the request, or only the commit.
      const cause = [error, await failure].find(isQuota)
      throw cause ? new OutboxQuotaError(cause) : error
    }
  }
}
