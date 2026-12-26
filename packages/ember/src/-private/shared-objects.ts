import { registerDestructor } from '@ember/destroyable'

interface Entry<T> {
  value: T
  count: number
}

/** Objects that owners share, by key. The last owner that goes releases its object. */
export class SharedObjects<T> {
  readonly #entries = new Map<string, Entry<T>>()
  readonly #release: (value: T) => void

  constructor(release: (value: T) => void) {
    this.#release = release
  }

  /** The objects that have an owner now. */
  get values(): T[] {
    return [...this.#entries.values()].map(entry => entry.value)
  }

  /** Gives the object of `key` to `owner`, and calls `make` for the first owner. */
  hold(owner: object, key: string, make: () => T): T {
    let entry = this.#entries.get(key)
    if (!entry) {
      entry = { value: make(), count: 0 }
      this.#entries.set(key, entry)
    }
    entry.count++
    const held = entry
    registerDestructor(owner, () => {
      if (--held.count > 0) return
      this.#entries.delete(key)
      this.#release(held.value)
    })
    return held.value
  }
}
