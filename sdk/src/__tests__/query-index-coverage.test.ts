import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createSourceIndex } from '@codebuff/indexer/source-index'
import { closeIndexStorage } from '@codebuff/indexer/durable-index-store'
import { createHostReadPolicy } from '@codebuff/common/util/project-path-containment'
import { queryIndexParams } from '@codebuff/common/tools/params/tool/query-index'
import { runNativeQueryIndex } from '../tools/query-index'
import { queryMcpSourceIndex } from '../mcp/query-source-index'

const executable = resolve(
  import.meta.dir,
  '../../../rust/target/release',
  process.platform === 'win32'
    ? 'openbuff-intelligence.exe'
    : 'openbuff-intelligence',
)
test.skipIf(
  !existsSync(executable) &&
    process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE !== '1',
)(
  'SDK and MCP retain incomplete graph coverage for paths, neighbors and references',
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'graph-coverage-')))
    writeFileSync(
      join(root, 'a.ts'),
      "import { missing } from 'unresolved-external-package'\nexport const a = missing\n",
    )
    writeFileSync(join(root, 'b.ts'), 'export const b = 1\n')
    const config = { backend: 'rust-sqlite' as const, exclude: [] as string[] }
    const source = createSourceIndex({
      root,
      config,
      env: { OPENBUFF_INTELLIGENCE_BINARY: executable },
    })
    try {
      for (const mode of ['neighbors', 'references', 'path'] as const) {
        const input = {
          query: '',
          limit: 20,
          mode,
          from: 'a.ts',
          ...(mode === 'path' ? { to: 'b.ts' } : {}),
        }
        const native = await runNativeQueryIndex({
          callId: `coverage-${mode}`,
          input,
          cwd: root,
          readPolicy: createHostReadPolicy(root, []),
          binding: { config, sourceIndex: source, customView: false },
        })
        const parsed = queryIndexParams.outputSchema.parse(native)[0]!.value
        expect(parsed.unknownClosure).toBe(true)
        expect(parsed.message).toContain('Graph coverage is incomplete')
        const mcp = await queryMcpSourceIndex(
          source,
          config,
          undefined,
          { query: '', options: input, timeoutMs: 5_000 },
          new AbortController().signal,
        )
        expect(mcp.unknownClosure).toBe(true)
        expect(mcp.message).toContain('Graph coverage is incomplete')
      }
    } finally {
      await (await source.nativeClient!()).shutdown().catch(() => {})
      await source.close()
      await closeIndexStorage(root)
      rmSync(root, { recursive: true, force: true })
    }
  },
)
