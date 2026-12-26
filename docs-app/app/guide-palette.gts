import Component from '@glimmer/component'
import { service } from '@ember/service'
import type RouterService from '@ember/routing/router-service'
import { modifier } from 'ember-modifier'
import type { Doc, Hit, SearchProvider, SearchQuery } from '@scribe-ts/core'
import { local } from '@scribe-ts/local'
import { CommandPalette, PaletteMachine } from '@scribe-ts/palette'
import { goTo } from './go-to.ts'
import { loadOnce } from './load-once.ts'

/** One search entry: a page (its h1), or one h2 or h3 section of it. */
export interface GuideEntry extends Doc {
  /** The URL of the page, with `#anchor` for a section. */
  id: string
  title: string
  page: string
  text: string
}

// Vite finds the pages at build time. Each one loads on the first search, not with the guide.
const PAGES = import.meta.glob<string>('./templates/**/*.md', { query: '?raw', import: 'default' })

/** Markdown to plain text: no emphasis, code ticks or link targets. A name keeps its `_`. */
const plain = (md: string) =>
  md
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*]|(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, '')
    .replace(/\s+/g, ' ')
    .trim()

/** The anchor that the guide gives a heading (as GitHub does). */
const slug = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .replace(/ /g, '-')

/** The lines of a page that are not in a code block. */
function proseLines(markdown: string): string[] {
  let fenced = false
  return markdown.split('\n').filter(line => {
    const fence = line.startsWith('```')
    if (fence) fenced = !fenced
    return !fence && !fenced
  })
}

/**
 * Gives each heading of one page its anchor. A page can repeat a heading: MiniSearch needs unique
 * ids, and GitHub adds -1, -2.
 */
function anchors(): (title: string) => string {
  const seen = new Map<string, number>()
  return title => {
    const base = slug(title)
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    return count ? `${base}-${count}` : base
  }
}

/** The entries of one page: `path` is relative to app/templates (`search/postgres.md`). */
export function entriesOf(path: string, markdown: string): GuideEntry[] {
  const url = `/${path}`
  const entries: GuideEntry[] = []
  let body: string[] = []
  const anchorOf = anchors()
  const flush = () => {
    const last = entries.at(-1)
    if (last) last.text = plain(body.join(' ')).slice(0, 300)
    body = []
  }
  for (const line of proseLines(markdown)) {
    const heading = /^(#{1,3}) (.+)$/.exec(line)
    if (!heading) {
      body.push(line)
      continue
    }
    flush()
    const title = plain(heading[2]!)
    const anchor = anchorOf(title)
    const id = heading[1] === '#' ? url : `${url}#${anchor}`
    entries.push({ id, title, page: entries[0]?.page ?? title, text: '' })
  }
  flush()
  return entries
}

const guide = loadOnce(async (): Promise<SearchProvider> => {
  const pages = await Promise.all(
    Object.entries(PAGES).map(async ([file, load]) =>
      entriesOf(file.replace('./templates/', ''), await load()),
    ),
  )
  const schema = { searchable: ['title', 'page', 'text'] }
  return local({ engine: 'minisearch', indexes: { guide: { schema, docs: pages.flat() } } })
})

/** The guide index as a search provider. It reads the pages on its first search. */
const guideSearch: SearchProvider = {
  name: 'guide',
  supports: [],
  async search<T extends Doc = Doc>(index: string, query: SearchQuery) {
    return (await guide()).search<T>(index, query)
  },
  async multiSearch(requests) {
    return (await guide()).multiSearch(requests)
  },
}

const label = (hit: Hit) => {
  const { title, page } = hit.document as GuideEntry
  return title === page ? title : `${page} › ${title}`
}

/** The Scribe palette over the guide: ⌘K / Ctrl+K, or the search of the header, opens it. */
export default class GuidePalette extends Component {
  @service declare router: RouterService

  palette = new PaletteMachine({
    commands: [],
    search: {
      provider: guideSearch,
      index: 'guide',
      label,
      onSelect: hit => goTo(this.router, hit.id),
    },
  })

  /**
   * The search control of the shared header and footer opens this palette. On ember-workbench.dev
   * the palette of the Workbench takes its place: it searches this guide and the other tools.
   */
  listen = modifier(() => {
    const click = (event: MouseEvent) => {
      const control = (event.target as Element | null)?.closest('[data-workbench-search]')
      const shared = document.querySelector('script[src*="command-palette/boot.js"]')
      if (!control || shared || event.metaKey || event.ctrlKey || event.shiftKey) return
      event.preventDefault()
      this.palette.open()
    }
    document.addEventListener('click', click)
    return () => document.removeEventListener('click', click)
  })

  <template>
    {{! The class tells the palette of the Workbench that this guide has its own search. }}
    <span class='guide-search' hidden {{this.listen}}></span>
    <CommandPalette @palette={{this.palette}} @placeholder='Search the guide…' />
  </template>
}
