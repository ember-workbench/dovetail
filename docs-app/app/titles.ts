/** Words the sidebar spells in capitals. */
const ACRONYMS = new Map([['crdt', 'CRDT']])

/** Names with a spelling of their own. */
const NAMES = new Map([['co-edit', 'Co-Edit']])

/**
 * A page or section's name in the sidebar, in title case: `store-feed` → "Store Feed",
 * `crdt-engines` → "CRDT Engines". A section's `index` page is its "Overview".
 */
export function title(name: string): string {
  const bare = name.replace(/\.(g[jt]s\.)?md$/, '')
  if (bare === 'index') return 'Overview'
  return (
    NAMES.get(bare) ??
    bare
      .split('-')
      .filter(Boolean)
      .map(word => ACRONYMS.get(word) ?? word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ')
  )
}
