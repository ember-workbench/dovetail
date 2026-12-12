// The end-to-end test of WI-C3 (NFR-C2): two Chromium browsers with fake media, one local
// Dovetail server, and a call of two people over the `signal` frame. No STUN or TURN server: the
// peers use host candidates. It is not part of `pnpm gate`, because the repo has no Playwright
// dependency (ADR 0033). Run it with a Playwright that has Chromium:
//
//   NODE_PATH=$(npm root -g) pnpm --filter @dovetail-ts/call test:e2e
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDovetailServer, listen } from '../../../server/src/index.ts'
import type { Listening } from '../../../server/src/index.ts'
import type { E2EProbe } from './page.ts'

/** The parts of Playwright that the test uses. */
interface Page {
  goto(url: string): Promise<unknown>
  evaluate<T>(run: () => T): Promise<T>
  waitForFunction(
    run: () => boolean,
    arg?: unknown,
    options?: { timeout: number },
  ): Promise<unknown>
  on(event: 'console', listener: (message: { text(): string }) => void): void
}
interface Browser {
  newPage(): Promise<Page>
  close(): Promise<void>
}
interface Playwright {
  chromium: { launch(options: { args: string[] }): Promise<Browser> }
}

const root = join(import.meta.dirname, '../../../..')
const packages = join(root, 'packages')

let dovetail: Listening
let pages: Server
let pagesUrl = ''
const browsers: Browser[] = []

beforeAll(async () => {
  const bundle = await build({
    entryPoints: [join(import.meta.dirname, 'page.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2022',
    alias: Object.fromEntries(
      ['call', 'core', 'crdt', 'protocol', 'transport-ws'].map(name => [
        `@dovetail-ts/${name}`,
        join(packages, name, 'src/index.ts'),
      ]),
    ),
  })
  const script = bundle.outputFiles[0]?.text ?? ''
  const server = createDovetailServer({
    authenticate: token => (token ? { id: token } : null),
    authorize: () => true,
    signals: true,
    onWarning: () => {},
  })
  dovetail = await listen(server, { port: 0, hostname: '127.0.0.1' })
  pages = createServer((request, response) => {
    if (request.url?.startsWith('/page.js')) {
      response.writeHead(200, { 'content-type': 'text/javascript' })
      response.end(script)
      return
    }
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end(
      '<!doctype html><html><body><script type="module" src="/page.js"></script></body></html>',
    )
  })
  await new Promise<void>(resolve => pages.listen(0, '127.0.0.1', resolve))
  const address = pages.address()
  pagesUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
})

afterAll(async () => {
  for (const browser of browsers) await browser.close()
  await dovetail?.close()
  await new Promise(resolve => pages?.close(resolve))
})

async function person(playwright: Playwright, name: string): Promise<Page> {
  const browser = await playwright.chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  })
  browsers.push(browser)
  const page = await browser.newPage()
  page.on('console', message => console.log(`[${name}] ${message.text()}`))
  const ws = `${dovetail.url.replace('http', 'ws')}/ws`
  await page.goto(`${pagesUrl}/?name=${name}&presence=channel&ws=${encodeURIComponent(ws)}`)
  return page
}

const probe = (page: Page) =>
  page.evaluate(() => {
    const e2e = window.e2e as E2EProbe
    return {
      state: e2e.state(),
      error: e2e.error(),
      version: e2e.version(),
      tracks: e2e.tracks(),
      videoWidth: e2e.videoWidth(),
      signalSizes: e2e.signalSizes(),
    }
  })

describe('a call of two people in two browsers', () => {
  it('connects, each person gets the audio and the video of the other, and presence uses the channel', async () => {
    const load = createRequire(import.meta.url)
    const playwright = load(process.env['PLAYWRIGHT_MODULE'] ?? 'playwright') as Playwright
    const ann = await person(playwright, 'ann')
    const bob = await person(playwright, 'bob')
    for (const page of [ann, bob]) {
      await page.waitForFunction(
        () => {
          const e2e = window.e2e
          return (
            e2e !== undefined &&
            e2e.state() === 'connected' &&
            e2e.tracks().length === 2 &&
            e2e.videoWidth() > 0
          )
        },
        undefined,
        { timeout: 30_000 },
      )
    }
    const results = [await probe(ann), await probe(bob)]
    console.log(
      JSON.stringify(
        results.map(r => ({
          ...r,
          largestSignal: Math.max(...r.signalSizes),
          signals: r.signalSizes.length,
          signalSizes: undefined,
        })),
      ),
    )
    for (const result of results) {
      expect(result.version).toBe(2)
      expect(result.state).toBe('connected')
      expect(result.tracks.sort()).toEqual([
        ['audio', 'live'],
        ['video', 'live'],
      ])
      expect(result.videoWidth).toBeGreaterThan(0)
      // The data of each signal is below the default limit of the server (16 384 bytes).
      expect(Math.max(...result.signalSizes)).toBeLessThan(16_384)
    }

    // WI-C4: the presence goes on the data channel.
    const before = await bob.evaluate(() => window.e2e?.channelApplied() ?? 0)
    await ann.evaluate(() => window.e2e?.setNote('on the channel'))
    await bob.waitForFunction(() => window.e2e?.peerNote() === 'on the channel', undefined, {
      timeout: 10_000,
    })
    const applied = await bob.evaluate(() => window.e2e?.channelApplied() ?? 0)
    expect(applied).toBeGreaterThan(before)

    // FR-C3: with no channel, the presence goes through the server.
    await ann.evaluate(() => window.e2e?.closeChannels())
    await ann.evaluate(() => window.e2e?.setNote('through the server'))
    await bob.waitForFunction(() => window.e2e?.peerNote() === 'through the server', undefined, {
      timeout: 10_000,
    })
    expect(await bob.evaluate(() => window.e2e?.channelApplied() ?? 0)).toBe(applied)
    expect((await probe(ann)).state).toBe('connected')
    console.log(JSON.stringify({ channelAppliedBefore: before, channelApplied: applied }))
  }, 60_000)
})
