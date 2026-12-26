// The small tools that the server modules share: the clock, the rooms and the publish.
import type { JsonApiDocument, Resource } from '@dovetail-ts/protocol'
import type { ServerClock, User } from './options'

/**
 * The clock of the modules. Its timers keep a Node process alive, and the ones of SYSTEM_CLOCK
 * do not: a retry or the last message of a job must not be lost when the process has no other
 * work.
 */
export const MODULE_CLOCK: ServerClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: id => clearTimeout(id as ReturnType<typeof setTimeout>),
}

export const randomId = (): string => crypto.randomUUID()

export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error)

/** The default name of a user, for a person: the `name`, when it is a string. */
export function userName(user: User): string | null {
  const { name } = user as { name?: unknown }
  return typeof name === 'string' ? name : null
}

/** The rooms of an option as a list, or `fallback` when the option is not there. */
export const roomsOf = (rooms: string | readonly string[] | undefined, fallback: string) =>
  rooms === undefined ? [fallback] : [rooms].flat()

/** Sends a resource to rooms. A copy for each room, because the feed log keeps the document. */
export function publishTo(
  server: { publish(room: string, document: JsonApiDocument): string },
  rooms: readonly string[],
  resource: Resource,
): void {
  for (const room of rooms) server.publish(room, { data: structuredClone(resource) })
}

/**
 * Calls a store that can give a value or a promise, and does not wait for the promise. A value
 * goes to `done` at once. Each error goes to `report`.
 */
export function callStore<T>(
  call: () => T | Promise<T>,
  report: (error: unknown) => void,
  done?: (value: T) => void,
): void {
  try {
    const given = call()
    if (given instanceof Promise) given.then(done).catch(report)
    else done?.(given)
  } catch (error) {
    report(error)
  }
}
