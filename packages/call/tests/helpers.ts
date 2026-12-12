// Test helpers of the call core: an in-memory signal path, a roster that the test sets, and a
// settle loop for the FakeClock.
import type { JsonObject } from '@dovetail-ts/protocol'
import type { FakeClock } from '../../test-support/src/index.ts'
import type { Roster, RosterEntry, Signaling } from '../src/index.ts'

/** Lets the promises and the timers of the FakeClock run. */
export async function settle(clock: FakeClock, ms = 0): Promise<void> {
  for (let i = 0; i < 40; i++) {
    await new Promise<void>(resolve => setImmediate(resolve))
    clock.tick(0)
  }
  if (ms > 0) {
    clock.tick(ms)
    await settle(clock)
  }
}

/** One signal path for each session. A signal goes to the session `to`, in a later task. */
export class SignalHub {
  readonly ends = new Map<string, TestSignaling>()
  /** Each signal that went through the hub. */
  readonly log: { from: string; to: string; data: JsonObject }[] = []
  /** When false, the hub drops each signal. */
  carry = true

  end(session: string): TestSignaling {
    const end = new TestSignaling(this, session)
    this.ends.set(session, end)
    return end
  }

  deliver(from: string, to: string, data: JsonObject): void {
    this.log.push({ from, to, data })
    if (!this.carry) return
    const copy = JSON.parse(JSON.stringify(data)) as JsonObject
    setImmediate(() => this.ends.get(to)?.receive(from, copy))
  }
}

export class TestSignaling implements Signaling {
  ready = true
  unavailable: string | undefined
  readonly #listeners = new Set<(from: string, data: JsonObject) => void>()
  readonly #changes = new Set<() => void>()

  constructor(
    readonly hub: SignalHub,
    readonly session: string,
  ) {}

  send(to: string, data: JsonObject): void {
    this.hub.deliver(this.session, to, data)
  }

  receive(from: string, data: JsonObject): void {
    for (const listener of [...this.#listeners]) listener(from, data)
  }

  subscribe(listener: (from: string, data: JsonObject) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  onChange(listener: () => void): () => void {
    this.#changes.add(listener)
    return () => this.#changes.delete(listener)
  }

  /** Sets `ready` and `unavailable`, and tells the listeners. */
  set(change: { ready?: boolean; unavailable?: string }): void {
    if (change.ready !== undefined) this.ready = change.ready
    if (change.unavailable !== undefined) this.unavailable = change.unavailable
    for (const listener of [...this.#changes]) listener()
  }
}

export class TestRoster implements Roster {
  entries: RosterEntry[] = []
  readonly #listeners = new Set<() => void>()

  constructor(entries: RosterEntry[] = []) {
    this.entries = entries
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  set(entries: RosterEntry[]): void {
    this.entries = entries
    for (const listener of [...this.#listeners]) listener()
  }
}
