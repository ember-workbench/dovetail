import { registerDestructor } from '@ember/destroyable'
import type RouterService from '@ember/routing/router-service'
import { goTo, stopScroll } from './go-to.ts'

/** True for a link to a heading on the current page. */
const isJump = (url: URL, current: URL) =>
  url.pathname === current.pathname && url.search === current.search && Boolean(url.hash)

/**
 * The app-relative path a link to `href` goes to, when the router should take it: same origin,
 * under the guide's rootURL, and not just a jump to a heading on the current page. Anything
 * else (the project site the guide is served under, other sites) is left to the browser.
 */
export function routablePath(href: string, here: string, rootURL: string): string | undefined {
  const url = new URL(href, here)
  const current = new URL(here)
  if (url.origin !== current.origin) return undefined
  if (isJump(url, current)) return undefined
  const root = rootURL.endsWith('/') ? rootURL : `${rootURL}/`
  if (url.pathname !== root.slice(0, -1) && !url.pathname.startsWith(root)) return undefined
  return `/${url.pathname.slice(root.length)}${url.search}${url.hash}`
}

/** True for a click with the main button and no key: each other click has its own use. */
const isPlainClick = (event: MouseEvent) =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey

/** The link that a click is on, when the browser would open it in this tab. */
function linkOf(event: MouseEvent): HTMLAnchorElement | undefined {
  const anchor = (event.target as Element | null)?.closest?.('a[href]')
  if (!(anchor instanceof HTMLAnchorElement)) return undefined
  const here = !anchor.target || anchor.target === '_self'
  return here && !anchor.hasAttribute('download') ? anchor : undefined
}

/**
 * Plain `<a href>` links (the ones in markdown and in Kolay's sidebar) become router transitions
 * instead of full page loads, until `owner` is destroyed.
 */
export function routeLinks(owner: object, router: RouterService): void {
  const handler = (event: MouseEvent) => {
    if (event.defaultPrevented || !isPlainClick(event)) return
    const anchor = linkOf(event)
    if (!anchor) return
    const path = routablePath(anchor.href, window.location.href, router.rootURL)
    if (path === undefined) return
    event.preventDefault()
    void goTo(router, path)
  }
  document.body.addEventListener('click', handler)
  registerDestructor(owner, () => {
    document.body.removeEventListener('click', handler)
    stopScroll()
  })
}
