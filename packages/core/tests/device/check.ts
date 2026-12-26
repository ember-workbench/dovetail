// The check of the file outbox on a real device (ADR 0044), for Safari on an iPhone. It is not a
// part of the gate or of the site. README.md in this folder tells how to run it.
import { FileOutbox } from '../../src/outbox'
import type { FileSender } from '../../src/outbox'
import { OutboxQuotaError, openOutboxDB } from '../../src/outbox-db'
import type { OutboxState } from '../../src/outbox-state'

const MB = 1024 * 1024
/** The page reads a file in parts of this size, so the check itself needs little memory. */
const PART = 4 * MB

function element<T extends HTMLElement>(id: string, type: new () => T): T {
  const found = document.getElementById(id)
  if (!(found instanceof type)) throw new Error(`No element ${id}`)
  return found
}

const pick = element('pick', HTMLInputElement)
const make = element('make', HTMLButtonElement)
const result = element('result', HTMLElement)
const list = element('files', HTMLUListElement)
const video = element('video', HTMLVideoElement)
const online = element('online', HTMLInputElement)
const answer = element('answer', HTMLSelectElement)
const device = element('device', HTMLElement)

const megabytes = (bytes: number) => `${(bytes / MB).toFixed(1)} MB`
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** FNV-1a on each byte. `crypto.subtle` needs HTTPS, and it needs the full file in memory. */
async function checksum(blob: Blob): Promise<string> {
  let hash = 0x811c9dc5
  for (let start = 0; start < blob.size; start += PART) {
    const part = new Uint8Array(await blob.slice(start, start + PART).arrayBuffer())
    for (const byte of part) hash = Math.imul(hash ^ byte, 0x01000193)
  }
  return (hash >>> 0).toString(16)
}

/** A file of `size` bytes that does not compress. */
function testFile(size: number): File {
  const parts: BlobPart[] = []
  for (let made = 0; made < size; made += PART) {
    const part = new Uint8Array(Math.min(PART, size - made))
    for (let i = 0; i < part.length; i += 65_536) {
      crypto.getRandomValues(part.subarray(i, i + 65_536))
    }
    // A Blob for each part, so the browser can move it out of the memory of the page.
    parts.push(new Blob([part]))
  }
  return new File(parts, 'test-file.bin')
}

const send: FileSender = async (file, { signal, onProgress }) => {
  for (let part = 1; part <= 10; part++) {
    await new Promise(resolve => setTimeout(resolve, 200))
    signal.throwIfAborted()
    onProgress((file.size * part) / 10)
  }
  const status = Number(answer.value)
  if (status >= 400) throw Object.assign(new Error(`HTTP ${status}`), { status })
}

const outbox = new FileOutbox({
  db: await openOutboxDB('dovetail-outbox-check'),
  send,
  network: {
    get isOnline() {
      return online.checked
    },
    subscribe(listener) {
      online.addEventListener('change', listener)
      return () => online.removeEventListener('change', listener)
    },
  },
})

async function save(makeFile: () => File): Promise<void> {
  result.textContent = 'Saving…'
  try {
    const file = makeFile()
    const sum = await checksum(file)
    const started = performance.now()
    await outbox.add(file, { meta: { sum } })
    const seconds = ((performance.now() - started) / 1000).toFixed(1)
    result.textContent = `Saved ${megabytes(file.size)} in ${seconds} s. Now reload the page.`
  } catch (error) {
    result.textContent =
      error instanceof OutboxQuotaError ? error.message : `FAIL: ${messageOf(error)}`
  }
  await showDevice()
}

async function readBack(id: string, size: number, sum: unknown): Promise<void> {
  result.textContent = 'Reading…'
  try {
    const blob = await outbox.blob(id)
    if (!blob) throw new Error('the file has no data')
    const same = blob.size === size && (await checksum(blob)) === sum
    result.textContent = `${same ? 'PASS' : 'FAIL: the data is different'}: ${megabytes(blob.size)}`
    if (!blob.type.startsWith('video/')) return
    URL.revokeObjectURL(video.src)
    video.src = URL.createObjectURL(blob)
    video.hidden = false
  } catch (error) {
    result.textContent = `FAIL: ${messageOf(error)}`
  }
}

function button(text: string, run: () => Promise<void>): HTMLButtonElement {
  const made = document.createElement('button')
  made.type = 'button'
  made.textContent = text
  made.addEventListener('click', () => void run())
  return made
}

function show(state: OutboxState): void {
  const rows = state.files.map(file => {
    const row = document.createElement('li')
    const percent = file.size ? Math.round((file.loaded / file.size) * 100) : 0
    const text = `${file.name}, ${megabytes(file.size)}: ${file.state}, ${percent}%, ${file.attempts} failed `
    row.append(
      text,
      button('Read back', () => readBack(file.id, file.size, file.meta?.['sum'])),
      button('Remove', () => outbox.discard(file.id)),
    )
    if (file.state === 'dead') row.append(button('Retry', () => outbox.retry(file.id)))
    return row
  })
  list.replaceChildren(...rows)
}

async function showDevice(): Promise<void> {
  // These APIs need HTTPS.
  const storage = window.isSecureContext ? navigator.storage : undefined
  const estimate = await storage?.estimate()
  const persisted = await storage?.persisted()
  device.textContent = [
    navigator.userAgent,
    `HTTPS: ${window.isSecureContext}`,
    `storage used: ${estimate ? megabytes(estimate.usage ?? 0) : 'not known'}`,
    `quota: ${estimate ? megabytes(estimate.quota ?? 0) : 'not known'}`,
    `persistent: ${persisted ?? 'not known'}`,
  ].join('; ')
}

pick.addEventListener('change', () => {
  const file = pick.files?.[0]
  if (file) void save(() => file)
})
make.addEventListener('click', () => void save(() => testFile(200 * MB)))
outbox.onChange(show)
outbox.onSent(file => (result.textContent = `Sent ${file.name}.`))
outbox.onDead(file => (result.textContent = `Dead: ${file.name}, ${file.error?.message}.`))
await outbox.start()
await showDevice()
