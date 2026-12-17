import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createSourceIndex } from './source-index'
import { closeIndexStorage } from './durable-index-store'

const binary = resolve(
  import.meta.dir,
  '../../../rust/target/release',
  process.platform === 'win32'
    ? 'openbuff-intelligence.exe'
    : 'openbuff-intelligence',
)
const enabled =
  existsSync(binary) || process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE === '1'
const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await closeIndexStorage(root)
    rmSync(root, { recursive: true, force: true })
  }
})

test.skipIf(!enabled)(
  'concurrent source views query their own reconciled policy and focus snapshot',
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'source-policies-')))
    roots.push(root)
    for (const folder of ['first', 'second']) {
      mkdirSync(join(root, folder))
      writeFileSync(
        join(root, folder, 'module.ts'),
        `export function InvoiceCanary${folder}() {}\n`,
      )
    }
    const env = { OPENBUFF_INTELLIGENCE_BINARY: binary }
    const first = createSourceIndex({
      root,
      env,
      config: { backend: 'rust-sqlite', exclude: ['second/'] },
    })
    const second = createSourceIndex({
      root,
      env,
      config: { backend: 'rust-sqlite', exclude: ['first/'] },
    })
    try {
      for (let iteration = 0; iteration < 12; iteration++) {
        const answers = await Promise.all(
          [first, second].map((source) =>
            source.query('InvoiceCanary', {
              focusPaths: ['first/module.ts', 'second/module.ts'],
              timeoutMs: 5_000,
            }),
          ),
        )
        for (const [index, folder] of ['first', 'second'].entries()) {
          const answer = answers[index]!
          expect(answer.status.backend).toBe('rust-sqlite')
          expect(answer.status.freshness).toBe('verified')
          expect(answer.results.map((row) => row.path)).toEqual([
            `${folder}/module.ts`,
          ])
          expect(answer.focusFiles?.map((row) => row.path)).toEqual([
            `${folder}/module.ts`,
          ])
          expect(answer.status.coverage?.truncated).toBe(false)
        }
      }
    } finally {
      await (await first.nativeClient!()).shutdown().catch(() => {})
      await Promise.all([first.close(), second.close()])
    }
  },
  20_000,
)
