import { createHighlighterCore } from 'shiki/core'
import { createOnigurumaEngine } from 'shiki/engine/oniguruma'
import { loadOnce } from './load-once.ts'

/**
 * GitHub's high-contrast themes: every token meets WCAG AA contrast on the guide's code
 * backgrounds, light and dark, so the pages pass their axe audits.
 */
export const THEMES = { light: 'github-light-high-contrast', dark: 'github-dark-high-contrast' }

/** Shiki has no Django template grammar; Jinja is the closest. */
export const LANG_ALIAS = { django: 'jinja' }

/** One Shiki instance for the pages and the example frames. */
export const highlighter = loadOnce(() =>
  createHighlighterCore({
    themes: [
      import('shiki/themes/github-light-high-contrast.mjs'),
      import('shiki/themes/github-dark-high-contrast.mjs'),
    ],
    langs: [
      import('shiki/langs/typescript.mjs'),
      import('shiki/langs/javascript.mjs'),
      import('shiki/langs/tsx.mjs'),
      import('shiki/langs/vue.mjs'),
      import('shiki/langs/svelte.mjs'),
      import('shiki/langs/glimmer-ts.mjs'),
      import('shiki/langs/glimmer-js.mjs'),
      import('shiki/langs/handlebars.mjs'),
      import('shiki/langs/css.mjs'),
      import('shiki/langs/html.mjs'),
      import('shiki/langs/bash.mjs'),
      import('shiki/langs/dockerfile.mjs'),
      import('shiki/langs/json.mjs'),
      import('shiki/langs/python.mjs'),
      import('shiki/langs/ruby.mjs'),
      import('shiki/langs/erb.mjs'),
      import('shiki/langs/jinja.mjs'),
    ],
    engine: createOnigurumaEngine(() => import('shiki/wasm')),
  }),
)
