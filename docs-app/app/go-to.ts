import type RouterService from '@ember/routing/router-service'

/** The id that a URL hash names. A hash that is not percent-encoded text is the id itself. */
export function hashId(hash: string): string {
  const id = hash.slice(1)
  try {
    return decodeURIComponent(id)
  } catch {
    return id
  }
}

let observer: MutationObserver | undefined
let timer: ReturnType<typeof setTimeout> | undefined

/** Stops the wait for a heading that is not there yet. */
export function stopScroll(): void {
  observer?.disconnect()
  clearTimeout(timer)
}

/** Scrolls to the heading `id`. The prose of a page renders after its route, so it can wait. */
function scrollWhenThere(id: string): void {
  const scroll = () => {
    const heading = document.getElementById(id)
    heading?.scrollIntoView()
    return Boolean(heading)
  }
  if (scroll()) return
  observer = new MutationObserver(() => scroll() && stopScroll())
  observer.observe(document.body, { childList: true, subtree: true })
  timer = setTimeout(stopScroll, 10_000)
}

/**
 * Goes to a path of the guide, and to the heading of its `#hash`. The router drops the hash of a
 * path, so this puts it back in the URL and scrolls. A later call replaces an earlier one.
 */
export async function goTo(router: RouterService, path: string): Promise<void> {
  stopScroll()
  const [page = '', hash] = path.split('#')
  const transition = router.transitionTo(page)
  try {
    await transition
  } catch (error) {
    // The reader went to another page before this one opened.
    if (transition.isAborted) return
    throw error
  }
  if (!hash) return
  history.replaceState(history.state, '', `${location.pathname}${location.search}#${hash}`)
  scrollWhenThere(hashId(`#${hash}`))
}
