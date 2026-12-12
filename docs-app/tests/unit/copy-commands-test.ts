import { module, test } from 'qunit'

/**
 * The guide shows two ways in: `pnpm add` and `npx @dovetail-ts/cli add`, the CLI that copies the
 * source in (getting-started/copy.md). These tests hold the guide to the manifest of the CLI
 * (packages/cli/registry, which `pnpm build` writes): each copy command names parts that the CLI
 * has, and the copy page names each part.
 */
const pages = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>('../../app/templates/**/*.md', {
      query: '?raw',
      import: 'default',
      eager: true,
    }),
  ).map(([path, source]) => [path.replace('../../app/templates/', ''), source]),
)
const manifests = Object.values(
  import.meta.glob<{ items: Record<string, unknown> }>(
    '../../../packages/cli/registry/manifest.json',
    { import: 'default', eager: true },
  ),
)

/** The part names of each copy command of a page. */
const copyCommands = (source: string): string[][] =>
  [...source.matchAll(/npx @dovetail-ts\/cli(?:@[\w.-]+)? add ([^\n`]+)/g)].map(match =>
    match[1]!
      .replace(/\s#.*$/, '')
      .split(/\s+/)
      // Flags, file names (`--diff editor.gts`) and placeholders (`[parts...]`) are not names.
      .filter(arg => /^[a-z][a-z-]*$/.test(arg)),
  )

module('Unit | copy commands', function () {
  test('the manifest of the CLI is built', function (assert) {
    assert.strictEqual(manifests.length, 1, 'run `pnpm build` to write packages/cli/registry')
  })

  test('each copy command of the guide names parts that the CLI has', function (assert) {
    const items = manifests[0]?.items ?? {}
    let checked = 0
    for (const [page, source] of Object.entries(pages)) {
      for (const names of copyCommands(source)) {
        for (const name of names) {
          checked++
          assert.true(name in items, `${page}: ${name}`)
        }
      }
    }
    assert.true(checked > 5, `checked ${checked} names`)
  })

  test('the copy page names each part of the CLI', function (assert) {
    const page = pages['getting-started/copy.md'] ?? ''
    for (const name of Object.keys(manifests[0]?.items ?? {})) {
      assert.true(page.includes(`\`${name}\``), name)
    }
  })

  test('the installation page has a copy command', function (assert) {
    assert.true(copyCommands(pages['getting-started/installation.md'] ?? '').length > 0)
  })

  test('the check reads the names of a command, and not its flags or its comment', function (assert) {
    assert.deepEqual(
      copyCommands(
        'npx @dovetail-ts/cli@latest add editor typing --diff editor.gts # the change\n' +
          'npx @dovetail-ts/cli add [parts...] [options]',
      ),
      [['editor', 'typing'], []],
    )
  })
})
