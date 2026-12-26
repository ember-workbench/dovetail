/** The listeners of one event. */
export class Emitter<T> {
  readonly #listeners = new Set<(value: T) => void>()

  /** Adds `listener`. Returns a function that removes it. */
  on(listener: (value: T) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  emit(value: T): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(value)
      } catch (error) {
        // The other listeners and the caller go on.
        console.error(error)
      }
    }
  }
}
