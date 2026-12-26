import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileOutbox, OutboxQuotaError, openOutboxDB } from '../src/index.ts'
import type { FileOutboxOptions, OutboxUpload, SendContext } from '../src/index.ts'
import { FakeClock, NetworkSwitch, installFakeIndexedDB } from '../../test-support/src/index.ts'
import { settle } from './helpers.ts'
import { FakeChannels, FakeLocks } from './tabs-fakes.ts'

/** A send in progress. The test ends it. */
interface Send {
  file: OutboxUpload
  context: SendContext
  resolve: () => void
  reject: (error: unknown) => void
}

const http = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status })
const blob = (text: string) => new Blob([text], { type: 'text/plain' })

/** One origin: the clock, the network, the locks and the channels that its tabs share. */
function origin() {
  const clock = new FakeClock()
  const network = new NetworkSwitch()
  const locks = new FakeLocks()
  const channels = new FakeChannels()
  const sends: Send[] = []
  const boxes: FileOutbox[] = []
  const tab = async (extra: Partial<FileOutboxOptions> = {}) => {
    const db = await openOutboxDB()
    const box = new FileOutbox({
      db,
      send: (file, context) =>
        new Promise<void>((resolve, reject) => sends.push({ file, context, resolve, reject })),
      locks,
      channel: channels.channel(),
      network,
      clock,
      random: () => 1,
      backoff: { base: 100, max: 1000 },
      ...extra,
    })
    boxes.push(box)
    const events: string[] = []
    box.onSent(file => events.push(`sent ${file.name}`))
    box.onDead(file => events.push(`dead ${file.name}`))
    box.onBatchDrained(({ batch }) => events.push(`drained ${batch}`))
    await box.start()
    await settle(clock)
    return { box, events, db }
  }
  const names = () => sends.map(send => send.file.name)
  /** Ends send number `index`, and waits until the outbox is quiet. */
  const answer = async (index: number, error?: unknown) => {
    if (error === undefined) sends[index]!.resolve()
    else sends[index]!.reject(error)
    await settle(clock)
  }
  return { clock, network, sends, names, answer, tab, boxes, settle: (ms = 0) => settle(clock, ms) }
}

describe('FileOutbox', () => {
  let uninstall = () => {}
  let o = origin()
  beforeEach(() => {
    uninstall = installFakeIndexedDB()
    o = origin()
  })
  afterEach(async () => {
    await Promise.all(o.boxes.map(box => box.stop()))
    uninstall()
  })

  it('gives a file to the sender with its data, and removes it when the sender resolves', async () => {
    const { box, events, db } = await o.tab()
    const [file] = await box.add(blob('hello'), { name: 'a.txt', batch: 'b1', meta: { note: '7' } })
    await o.settle()
    expect(file).toMatchObject({ name: 'a.txt', type: 'text/plain', size: 5, batch: 'b1' })
    const sent = o.sends[0]!.file
    expect(sent).toMatchObject({ id: file!.id, name: 'a.txt', meta: { note: '7' } })
    expect(await sent.blob.text()).toBe('hello')
    await o.answer(0)
    expect(box.state.files).toEqual([])
    expect(await db.count('files')).toBe(0)
    expect(await db.count('blobs')).toBe(0)
    expect(box.state.sent).toEqual([expect.objectContaining({ id: file!.id, name: 'a.txt' })])
    expect(events).toEqual(['sent a.txt', 'drained b1'])
  })

  it('takes the name of a File, and gives each add() a batch id', async () => {
    const { box } = await o.tab()
    const one = await box.add([new File(['1'], '1.png'), new File(['2'], '2.png')])
    const two = await box.add(new File(['3'], '3.png'))
    expect(one.map(f => f.name)).toEqual(['1.png', '2.png'])
    expect(one[0]!.batch).toBe(one[1]!.batch)
    expect(two[0]!.batch).not.toBe(one[0]!.batch)
  })

  it('works on a page with no crypto.randomUUID', async () => {
    const real = globalThis.crypto
    vi.stubGlobal('crypto', { getRandomValues: real.getRandomValues.bind(real) })
    try {
      const { box } = await o.tab()
      const files = await box.add([blob('1'), blob('2')])
      expect(files[0]!.id).toMatch(/^[0-9a-f]{32}$/)
      expect(files[0]!.id).not.toBe(files[1]!.id)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('sends one file at a time, in order', async () => {
    const { box } = await o.tab()
    await box.add([blob('1'), blob('22')], { name: 'x' })
    await box.add(blob('333'), { name: 'y' })
    await o.settle()
    expect(o.names()).toEqual(['x'])
    await o.answer(0)
    await o.answer(1)
    expect(o.sends.map(s => s.file.size)).toEqual([1, 2, 3])
  })

  it('keeps the files after a reload, and sends them from the beginning', async () => {
    o.network.set('offline')
    const first = await o.tab()
    const [file] = await first.box.add(blob('video'), { name: 'v.mp4' })
    await first.box.stop()
    first.db.close()
    const { box } = await o.tab()
    expect(box.state.files).toEqual([expect.objectContaining({ id: file!.id, state: 'waiting' })])
    expect(await (await box.blob(file!.id))!.text()).toBe('video')
    expect(o.sends).toEqual([])
    o.network.set('online')
    await o.settle()
    expect(await o.sends[0]!.file.blob.text()).toBe('video')
  })

  it.each([400, 422, 499])('makes a file dead at once on a %i', async status => {
    const { box, events } = await o.tab()
    await box.add(blob('1'), { name: 'a', batch: 'b' })
    await o.settle()
    await o.answer(0, http(status))
    await o.settle(60_000)
    expect(o.sends).toHaveLength(1)
    expect(box.state.files).toEqual([
      expect.objectContaining({ state: 'dead', error: { status, message: `HTTP ${status}` } }),
    ])
    expect(events).toEqual(['dead a'])
  })

  it.each([
    ['a network error', new TypeError('Failed to fetch')],
    ['a 500', http(500)],
    ['a 503', http(503)],
    ['an error that is no object', 'gone'],
  ])('retries with a longer backoff after %s', async (_name, error) => {
    const { box } = await o.tab()
    await box.add(blob('1'))
    await o.settle()
    for (const [index, wait] of [100, 200, 400, 800, 1000, 1000].entries()) {
      await o.answer(index, error)
      await o.settle(wait - 1)
      expect(o.sends).toHaveLength(index + 1)
      await o.settle(1)
      expect(o.sends).toHaveLength(index + 2)
    }
    expect(box.state.files[0]).toMatchObject({ state: 'sending', attempts: 6 })
  })

  it('sends the other files while a file waits for its backoff', async () => {
    const { box } = await o.tab()
    await box.add(blob('1'), { name: 'bad' })
    await box.add(blob('2'), { name: 'good' })
    await o.settle()
    await o.answer(0, http(500))
    expect(o.names()).toEqual(['bad', 'good'])
    await o.answer(1)
    await o.settle(100)
    expect(o.names()).toEqual(['bad', 'good', 'bad'])
  })

  it('waits while offline, and sends at once when the network is back', async () => {
    const { box } = await o.tab()
    await box.add(blob('1'))
    await o.settle()
    o.network.set('offline')
    await o.answer(0, new TypeError('Failed to fetch'))
    await o.settle(60_000)
    expect(o.sends).toHaveLength(1)
    expect(box.state.online).toBe(false)
    o.network.set('online')
    await o.settle()
    expect(o.sends).toHaveLength(2)
    expect(box.state.online).toBe(true)
  })

  it('does not wait for the backoff when the network comes back', async () => {
    const { box } = await o.tab({ backoff: { base: 1e6, max: 1e6 } })
    await box.add(blob('1'))
    await o.settle()
    await o.answer(0, http(500))
    o.network.set('offline')
    o.network.set('online')
    await o.settle()
    expect(o.sends).toHaveLength(2)
  })

  it('retries a dead file, and the batch drains when it is sent', async () => {
    const { box, events } = await o.tab()
    const [bad] = await box.add([blob('1'), blob('2')], { name: 'f', batch: 'b' })
    await o.settle()
    await o.answer(0, http(422))
    await o.answer(1)
    expect(events).toEqual(['dead f', 'sent f'])
    await box.retry(bad!.id)
    await o.settle()
    expect(box.state.files[0]).toMatchObject({ state: 'sending', attempts: 0 })
    expect(box.state.files[0]!.error).toBeUndefined()
    await o.answer(2)
    expect(events).toEqual(['dead f', 'sent f', 'sent f', 'drained b'])
  })

  it('discards a dead file, and that drains the batch', async () => {
    const { box, events, db } = await o.tab()
    const [file] = await box.add(blob('1'), { name: 'f', batch: 'b' })
    await o.settle()
    await o.answer(0, http(404))
    await box.discard(file!.id)
    await box.discard(file!.id)
    expect(box.state.files).toEqual([])
    expect(await db.count('blobs')).toBe(0)
    expect(events).toEqual(['dead f', 'drained b'])
  })

  it('aborts the send of a file that the user discards, and sends the next file', async () => {
    const { box, events } = await o.tab()
    const [file] = await box.add([blob('1'), blob('22')], { name: 'f' })
    await o.settle()
    await box.discard(file!.id)
    await o.settle()
    expect(o.sends[0]!.context.signal.aborted).toBe(true)
    expect(o.sends.map(s => s.file.size)).toEqual([1, 2])
    // The sender of the discarded file ends late: no event, and no change of the state.
    await o.answer(0)
    expect(events).toEqual([])
    expect(box.state.counts).toEqual({ waiting: 0, sending: 1, dead: 0, sent: 0 })
  })

  it('gives the progress of the file and of the open batches', async () => {
    const { box } = await o.tab()
    await box.add([blob('1234'), blob('123456')], { name: 'f' })
    await o.settle()
    expect(box.state.progress).toBe(0)
    o.sends[0]!.context.onProgress(2)
    expect(box.state.files.map(f => f.loaded)).toEqual([2, 0])
    expect(box.state.progress).toBe(0.2)
    await o.answer(0)
    expect(box.state.progress).toBe(0.4)
    // The late progress of an old send does not count.
    o.sends[0]!.context.onProgress(4)
    expect(box.state.files.map(f => f.loaded)).toEqual([0])
    // A body with its headers can be larger than the file.
    o.sends[1]!.context.onProgress(900)
    expect(box.state.progress).toBe(1)
    await o.answer(1)
    expect(box.state).toMatchObject({ progress: 1, files: [] })
    expect(box.state.counts.sent).toBe(2)
  })

  it('starts the progress again after a failure', async () => {
    const { box } = await o.tab()
    await box.add(blob('1234'))
    await o.settle()
    o.sends[0]!.context.onProgress(3)
    await o.answer(0, http(500))
    expect(box.state.files[0]).toMatchObject({ state: 'waiting', loaded: 0, attempts: 1 })
  })

  it('rejects add() with a quota error when the storage is full, and keeps none of the files', async () => {
    const { box, db } = await o.tab()
    const real = IDBObjectStore.prototype.put
    const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (this.name === 'blobs') throw new DOMException('Full', 'QuotaExceededError')
      return key === undefined ? real.call(this, value) : real.call(this, value, key)
    })
    const error = await box.add([blob('1'), blob('2')]).catch((e: unknown) => e)
    put.mockRestore()
    expect(error).toBeInstanceOf(OutboxQuotaError)
    expect((error as Error).cause).toMatchObject({ name: 'QuotaExceededError' })
    expect(await db.count('files')).toBe(0)
    expect(box.state.files).toEqual([])
    // The outbox works after it.
    await box.add(blob('3'))
    await o.settle()
    expect(o.sends).toHaveLength(1)
  })

  it('rejects add() with a quota error when the commit fails', async () => {
    const { box, db } = await o.tab()
    const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
    ) {
      const tx = this.transaction
      Object.defineProperty(tx, 'error', { get: () => new DOMException('', 'QuotaExceededError') })
      const request = this.count()
      request.addEventListener('success', () => tx.abort())
      return request as unknown as IDBRequest<IDBValidKey>
    })
    const adding = box.add(blob('1'))
    await expect(adding).rejects.toBeInstanceOf(OutboxQuotaError)
    put.mockRestore()
    expect(await db.count('files')).toBe(0)
  })

  it('does not send a file again when only its remove failed', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { box, events } = await o.tab()
    await box.add(blob('1'), { name: 'f', batch: 'b' })
    await o.settle()
    const remove = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(() => {
      throw new DOMException('Broken', 'UnknownError')
    })
    await o.answer(0)
    remove.mockRestore()
    expect(events).toEqual([])
    await o.settle(100)
    expect(o.sends).toHaveLength(1)
    expect(events).toEqual(['sent f', 'drained b'])
    expect(log).toHaveBeenCalled()
    log.mockRestore()
  })

  it('makes a file dead when the browser lost its data', async () => {
    o.network.set('offline')
    const { box, events, db } = await o.tab()
    const [file] = await box.add(blob('1'), { name: 'f' })
    await db.delete('blobs', file!.id)
    o.network.set('online')
    await o.settle()
    expect(o.sends).toEqual([])
    expect(events).toEqual(['dead f'])
  })

  it('retries after a sender that throws and gives no promise', async () => {
    let calls = 0
    const send = () => {
      calls++
      throw new Error('bug')
    }
    const { box } = await o.tab({ send })
    await box.add(blob('1'))
    await o.settle()
    expect(calls).toBe(1)
    await o.settle(100)
    expect(calls).toBe(2)
  })

  it('goes on when a listener throws', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { box, events } = await o.tab()
    box.onSent(() => {
      throw new Error('host')
    })
    await box.add([blob('1'), blob('2')], { name: 'f', batch: 'b' })
    await o.settle()
    await o.answer(0)
    await o.answer(1)
    expect(events).toEqual(['sent f', 'sent f', 'drained b'])
    log.mockRestore()
  })

  describe('with two tabs', () => {
    it('sends only in the leader tab, and shows the state and the events in each tab', async () => {
      const a = await o.tab()
      const b = await o.tab()
      expect([a.box.state.leader, b.box.state.leader]).toEqual([true, false])
      const seen: string[] = []
      b.box.onChange(state => seen.push(...state.files.map(f => f.state)))
      await b.box.add(blob('1234'), { name: 'f', batch: 'b' })
      await o.settle()
      expect(o.sends).toHaveLength(1)
      o.sends[0]!.context.onProgress(1)
      await o.settle()
      expect(b.box.state.files[0]).toMatchObject({ state: 'sending', loaded: 1 })
      expect(b.box.state.progress).toBe(0.25)
      await o.answer(0)
      for (const { box, events } of [a, b]) {
        expect(events).toEqual(['sent f', 'drained b'])
        expect(box.state.files).toEqual([])
        expect(box.state.sent.map(f => f.name)).toEqual(['f'])
      }
    })

    it('shows a dead file in each tab, and takes a retry and a discard of each tab', async () => {
      const a = await o.tab()
      const b = await o.tab()
      const [file] = await a.box.add(blob('1'), { name: 'f', batch: 'b' })
      await o.settle()
      await o.answer(0, http(400))
      expect(b.events).toEqual(['dead f'])
      expect(b.box.state.counts.dead).toBe(1)
      await b.box.retry(file!.id)
      await o.settle()
      expect(o.sends).toHaveLength(2)
      await b.box.discard(file!.id)
      await o.settle()
      expect(o.sends[1]!.context.signal.aborted).toBe(true)
      expect(a.events).toEqual(['dead f', 'drained b'])
      expect(b.events).toEqual(['dead f', 'drained b'])
      expect(a.box.state.files).toEqual([])
    })

    it('gives the lead to the other tab at stop(), which sends the file again', async () => {
      const a = await o.tab()
      const b = await o.tab()
      await a.box.add(blob('1'), { name: 'f' })
      await o.settle()
      await a.box.stop()
      a.db.close()
      await o.settle()
      expect(o.sends[0]!.context.signal.aborted).toBe(true)
      expect(b.box.state.leader).toBe(true)
      expect(o.sends).toHaveLength(2)
      expect(b.box.state.files[0]).toMatchObject({ state: 'sending', attempts: 0 })
      await o.answer(1)
      expect(b.events[0]).toBe('sent f')
    })
  })

  it('leaves no timer and sends nothing after stop()', async () => {
    const { box } = await o.tab()
    await box.add(blob('1'))
    await o.settle()
    await o.answer(0, http(500))
    await box.stop()
    expect(o.clock.pending).toBe(0)
    o.network.set('offline')
    o.network.set('online')
    await o.settle(60_000)
    expect(o.sends).toHaveLength(1)
  })
})
