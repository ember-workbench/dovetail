// The `dovetail-outbox` service: the file outbox of the core (ADR 0044) with tracked state.
import Service from '@ember/service'
import { tracked } from '@glimmer/tracking'
import { waitForPromise } from '@ember/test-waiters'
import { FileOutbox, openOutboxDB } from '@dovetail-ts/core'
import type {
  AddFilesOptions,
  FileOutboxOptions,
  OutboxDB,
  OutboxEntry,
  OutboxFile,
  OutboxState,
  SentFile,
} from '@dovetail-ts/core'

/** What the host gives to `configure()`: the sender, and the other options of `FileOutbox`. */
export interface OutboxConfig extends Omit<FileOutboxOptions, 'db'> {
  /** The name of the IndexedDB database. The default is `dovetail-outbox`. */
  dbName?: string
}

export default class DovetailOutboxService extends Service {
  /** The files in the outbox, in order. */
  @tracked files: readonly OutboxEntry[] = []
  /** The files that were sent after this page loaded, in order. */
  @tracked sent: readonly SentFile[] = []
  /** The number of files in each state. */
  @tracked counts: OutboxState['counts'] = { waiting: 0, sending: 0, dead: 0, sent: 0 }
  /** The progress of the batches that still have a file to send, from 0 to 1. */
  @tracked progress = 1
  /** True when the device is online. */
  @tracked online = true
  /** True when this tab sends the files. */
  @tracked leader = false

  outbox: FileOutbox | undefined
  #db: Promise<OutboxDB> | undefined
  #stop: (() => void) | undefined

  /** Opens the database, and starts the outbox. Call it once, for example in the application route. */
  async configure({ dbName, ...options }: OutboxConfig): Promise<void> {
    if (this.#db) throw new Error('Dovetail: the outbox is already configured.')
    this.#db = openOutboxDB(dbName)
    const db = await this.#db
    // `willDestroy` closes the database.
    if (this.isDestroying) return
    const outbox = new FileOutbox({ ...options, db })
    this.outbox = outbox
    this.#stop = outbox.onChange(state => this.#show(state))
    await outbox.start()
  }

  /** Saves files. Rejects with an `OutboxQuotaError` when the storage is full. */
  add(files: Blob | readonly Blob[], options?: AddFilesOptions): Promise<OutboxFile[]> {
    return this.#configured().add(files, options)
  }

  /** The data of a file in the outbox, for example for a preview. */
  blob(id: string): Promise<Blob | undefined> {
    return this.#configured().blob(id)
  }

  /** Sends a dead file again. */
  retry(id: string): Promise<void> {
    return this.#configured().retry(id)
  }

  /** Removes a file in any state. */
  discard(id: string): Promise<void> {
    return this.#configured().discard(id)
  }

  /** Calls `listener` when a file is sent. Returns a function that stops it. */
  onSent(listener: (file: SentFile) => void): () => void {
    return this.#configured().onSent(listener)
  }

  /** Calls `listener` when a file is dead. Returns a function that stops it. */
  onDead(listener: (file: OutboxFile) => void): () => void {
    return this.#configured().onDead(listener)
  }

  /** Calls `listener` when the last file of a batch leaves the outbox. */
  onBatchDrained(listener: (event: { batch: string }) => void): () => void {
    return this.#configured().onBatchDrained(listener)
  }

  willDestroy(): void {
    super.willDestroy()
    this.#stop?.()
    const { outbox } = this
    const db = this.#db
    // `stop()` waits for the storage work, so the database can close after it.
    void waitForPromise(
      (async () => {
        await outbox?.stop()
        ;(await db)?.close()
      })(),
    )
  }

  #show(state: OutboxState): void {
    this.files = state.files
    this.sent = state.sent
    this.counts = state.counts
    this.progress = state.progress
    this.online = state.online
    this.leader = state.leader
  }

  #configured(): FileOutbox {
    if (!this.outbox) throw new Error('Dovetail: call `configure()` on the outbox first.')
    return this.outbox
  }
}

declare module '@ember/service' {
  interface Registry {
    'dovetail-outbox': DovetailOutboxService
  }
}
