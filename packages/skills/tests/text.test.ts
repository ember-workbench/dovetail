import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '../../..')
const assets = join(import.meta.dirname, '../assets/skills')
const skills = readdirSync(assets)
const read = (skill: string) => readFileSync(join(assets, skill, 'SKILL.md'), 'utf8')
const all = skills.map(read).join('\n')

/** The `name` and `exports` of each package of the repo. */
const packages = new Map(
  readdirSync(join(root, 'packages')).map(dir => {
    const pkg = JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8')) as {
      name: string
      exports?: Record<string, unknown>
    }
    return [pkg.name, { dir, exports: Object.keys(pkg.exports ?? {}) }]
  }),
)

/** Each source file of a package, as one text. */
const source = (dir: string): string => {
  const walk = (d: string): string[] =>
    readdirSync(d, { withFileTypes: true }).flatMap(e =>
      e.isDirectory() ? walk(join(d, e.name)) : /\.g?ts$/.test(e.name) ? [join(d, e.name)] : [],
    )
  return walk(join(root, 'packages', dir, 'src'))
    .map(f => readFileSync(f, 'utf8'))
    .join('\n')
}

/** True when the source has an export statement that names `name`. */
const exports = (text: string, name: string): boolean =>
  new RegExp(
    `export\\s+(?:declare\\s+)?(?:default\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:function\\*?|class|const|let|interface|type|enum)\\s+${name}\\b`,
  ).test(text) || new RegExp(`export\\s+(?:type\\s+)?\\{[^}]*\\b${name}\\b[^}]*\\}`).test(text)

describe('each skill', () => {
  it.each(skills)('%s has valid front matter', skill => {
    const text = read(skill)
    const match = /^---\nname: ([^\n]+)\ndescription: ([^\n]+)\n---\n/.exec(text)
    expect(match, skill).not.toBeNull()
    const [, name, description] = match!
    expect(name).toBe(skill)
    expect(name).toMatch(/^[a-z0-9-]{1,64}$/)
    expect(description!.length).toBeGreaterThan(40)
    expect(description!.length).toBeLessThanOrEqual(1024)
    expect(description).toMatch(/\bUse when\b/)
  })
})

describe('the shipped text', () => {
  it('names only packages and entries that exist', () => {
    const named = [...all.matchAll(/@dovetail-ts\/([a-z][a-z0-9-]*[a-z0-9])(?:\/([a-z][\w-]*))?/g)]
    expect(named.length).toBeGreaterThan(10)
    for (const [text, name, sub] of named) {
      const pkg = packages.get(`@dovetail-ts/${name}`)
      expect(pkg, text).toBeDefined()
      if (sub)
        expect(
          pkg!.exports.some(e => e === `./${sub}` || e === './*'),
          text,
        ).toBe(true)
    }
  })

  it('names only gems that exist', () => {
    const gems = new Set(
      readdirSync(join(root, 'ruby')).filter(dir =>
        existsSync(join(root, 'ruby', dir, `${dir}.gemspec`)),
      ),
    )
    for (const [, gem] of all.matchAll(/(?:bundle add|gem ['"])\s*['"]?([\w-]+)/g)) {
      expect(gems.has(gem!), gem).toBe(true)
    }
  })

  it('names only Python packages that exist', () => {
    const pythons = new Set(
      readdirSync(join(root, 'python')).filter(dir =>
        existsSync(join(root, 'python', dir, 'pyproject.toml')),
      ),
    )
    const named = [...all.matchAll(/pip install\s+"?([\w-]+)/g)]
    expect(named.length).toBeGreaterThan(0)
    for (const [, name] of named) expect(pythons.has(name!), name).toBe(true)
  })

  it('imports only names that the package exports', () => {
    const imports = [
      ...all.matchAll(
        /import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+'(@dovetail-ts\/[\w-]+)(?:\/[\w-]+)?'/g,
      ),
    ]
    expect(imports.length).toBeGreaterThan(10)
    const cache = new Map<string, string>()
    for (const [, names, pkgName] of imports) {
      const dir = packages.get(pkgName!)!.dir
      if (!cache.has(dir)) cache.set(dir, source(dir))
      for (const raw of names!.split(',')) {
        const name = raw.replace(/^\s*type\s+/, '').trim()
        if (name) expect(exports(cache.get(dir)!, name), `${name} from ${pkgName}`).toBe(true)
      }
    }
  })

  it('links only to guide pages that exist', () => {
    const links = [
      ...all.matchAll(/https:\/\/ember-workbench\.dev\/dovetail\/guide\/([\w/-]+\.md)/g),
    ]
    expect(links.length).toBeGreaterThan(3)
    for (const [url, page] of links) {
      expect(existsSync(join(root, 'docs-app/app/templates', page!)), url).toBe(true)
    }
  })

  it('names the API that an agent needs', () => {
    for (const name of [
      'configure(',
      'getToken',
      'storeSink',
      'WebSocketTransport',
      'CableTransport',
      'SseTransport',
      'SocketIoTransport',
      'dbName',
      'authenticate',
      'timingSafeEqual',
      'secure_compare',
      '=== true',
      'handleWrite',
      'applied.has(id)',
      'validateUpdate',
      'validate_update',
      'authorizeAwareness',
      'maxMessageBytes',
      'maxPayload',
      'broadcasts_dovetail',
      '@broadcasts',
      'attributes=',
      'DovetailConsumer',
      'compare_digest',
      'is True',
      'attributes:',
      'retry(',
      'discard(',
      'reload',
      'onReset',
      'tempId',
      'isHexColor',
      'undoRedo: false',
      'capabilities',
      'inPageServer',
      'FakeClock',
      'NetworkSwitch',
      'FakeHub',
      'LOCAL_LOCKS',
      'retryAssertions',
      'heartbeatInterval: 0',
      'installFakeIndexedDB',
      '.should.',
    ]) {
      expect(all, name).toContain(name)
    }
  })

  it('lists each harness of test-support', () => {
    const testSupport = source(packages.get('@dovetail-ts/test-support')!.dir)
    const harnesses = [...testSupport.matchAll(/export class (\w+Harness)\b/g)].map(m => m[1]!)
    expect(harnesses.length).toBeGreaterThan(10)
    const testing = read('dovetail-testing')
    for (const harness of harnesses) expect(testing, harness).toContain(harness)
  })

  it('has the security checklist', () => {
    const server = read('dovetail-server')
    expect(server).toMatch(/## Security checklist/)
    expect(server).toMatch(/never give a missing or blank token to a database query/i)
  })

  it('names no internal file, no suppression, and no assertion other than the matchers', () => {
    for (const skill of skills) {
      const text = read(skill)
      expect(text, skill).not.toMatch(
        /\bADRs?\b|docs\/protocol\.md|@ts-ignore|@ts-expect-error|eslint-disable|\bassert\.|\bexpect\(/,
      )
    }
  })
})
