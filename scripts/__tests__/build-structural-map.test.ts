import { afterEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { getNativeIndexClient } from '../../packages/indexer/src/repository-service-client'

const script = resolve(import.meta.dir, '../build-structural-map.ts')
const binary = ['release', 'debug']
  .map((profile) =>
    resolve(
      import.meta.dir,
      `../../rust/target/${profile}/openbuff-intelligence`,
    ),
  )
  .find(existsSync)
const temporary: string[] = []

afterEach(() => {
  for (const dir of temporary.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

function fixture(backend: 'auto' | 'embedded' = 'auto') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'map-')))
  temporary.push(dir)
  const root = join(dir, 'project')
  const home = join(dir, 'home')
  const tmp = join(dir, 'tmp')
  for (const path of [home, tmp, join(root, 'src'), join(root, 'lib')]) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
  }
  writeFileSync(
    join(root, 'src/index.ts'),
    "import { MapWidget } from '../lib/widget'\nexport const app = new MapWidget()\n",
  )
  writeFileSync(join(root, 'lib/widget.ts'), 'export class MapWidget {}\n')
  writeFileSync(join(root, 'excluded.ts'), 'export const HiddenValue = 0\n')
  const config = join(home, 'openbuff.json')
  writeFileSync(
    config,
    JSON.stringify({
      indexing: { exclude: ['excluded.ts'] },
      intelligence: { backend, authorizedMigration: backend === 'embedded' },
    }),
  )
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: tmp,
    XDG_RUNTIME_DIR: tmp,
    OPENBUFF_CONFIG_DIR: home,
    OPENBUFF_PROVIDER_CONFIG: config,
    OPENBUFF_INTELLIGENCE_BINARY: join(dir, 'missing-binary'),
  }
  function run(...args: string[]) {
    const result = spawnSync(
      process.execPath,
      ['--no-env-file', '--no-install', script, '--root', root, ...args],
      { cwd: dir, env, encoding: 'utf8', timeout: 15_000 },
    )
    if (result.error) throw result.error
    return result
  }
  const cache = join(root, '.codebuff-index')
  return { root, env, run, cache, out: join(root, 'MAP.md') }
}

test('help and staleness checks never initialize an index or rewrite the map', () => {
  const { run, cache, out } = fixture()
  expect(run('--help').stdout).toContain(
    'Usage: bun run scripts/build-structural-map.ts',
  )
  expect(run('--check-stale').status).toBe(1)
  writeFileSync(out, 'corrupt')
  expect(run('--check-stale').status).toBe(2)
  const map = `- **Built at:** ${new Date().toISOString()}\n`
  writeFileSync(out, map)
  expect(run('--check-stale').status).toBe(0)
  expect(run('--check-stale', '--max-age-minutes', '0').status).toBe(1)
  expect(readFileSync(out, 'utf8')).toBe(map)
  expect(existsSync(cache)).toBe(false)
})

test.skipIf(process.platform === 'win32')(
  'a failed native selection never starts an embedded publisher',
  () => {
    const { run, cache, out } = fixture()
    const result = run()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('OPENBUFF_INTELLIGENCE_BINARY')
    expect(existsSync(cache)).toBe(false)
    expect(existsSync(out)).toBe(false)
  },
)

test.skipIf(process.platform !== 'linux')(
  'embedded selection keeps complete graph details and the sessions default',
  () => {
    const { run, root } = fixture('embedded')
    const sessions = join(root, '.agents/sessions')
    mkdirSync(sessions, { recursive: true })
    const out = join(sessions, 'structural-map.md')
    const result = run()
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toContain(`Structural map written to: ${out}`)
    const map = readFileSync(out, 'utf8')
    expect(map).toContain('# Structural Map — project')
    expect(map).toContain('- **Total files indexed:** 2')
    expect(map).toMatch(/^- \*\*Graph:\*\* \d+ nodes, \d+ edges$/m)
    expect(map).toContain('## Entry points\n- `src/index.ts`')
    expect(map).toContain('## Largest files per directory')
    expect(map).toContain('## Most-imported files (likely key modules)')
    expect(map).toContain(
      '## Cross-directory dependencies (architectural layering)',
    )
    expect(map).toContain('## Shard sizing hint')
    expect(map).toContain('## Native audit inventory')
    expect(map).not.toContain('excluded.ts')
  },
  20_000,
)

test.skipIf(process.platform !== 'linux' || !binary)(
  'Rust supplies bounded symbols and dependencies without publishing the embedded graph',
  async () => {
    const { root, run, env, cache } = fixture()
    env.OPENBUFF_INTELLIGENCE_BINARY = binary!
    const out = join(env.HOME, 'maps/project.md')
    try {
      const result = run('--out', out)
      expect(result.status, result.stderr).toBe(0)
      expect(result.stderr).toContain('Rendering map from 2 files...')
      const map = readFileSync(out, 'utf8')
      expect(map).toContain('- **Total files indexed:** 2')
      expect(map).toMatch(/\*\*Graph:\*\* .*sample/i)
      expect(map).toContain('## Entry points\n- `src/index.ts`')
      expect(map).toContain('MapWidget')
      expect(map).toContain('| 1 | `lib/widget.ts` |')
      expect(map).toContain('| 1 | `src` → `lib` |')
      expect(map).toContain('- **Languages:** typescript')
      expect(map).not.toContain('excluded.ts')
      expect(existsSync(join(cache, '.openbuff-normalized-index'))).toBe(false)
      expect(run('--out', out, '--check-stale').status).toBe(0)
    } finally {
      // The fixture owns this standalone service and its private runtime directory.
      if (existsSync(join(cache, 'identity.json'))) {
        await (await getNativeIndexClient({ root, env })).shutdown()
      }
    }
  },
  25_000,
)
