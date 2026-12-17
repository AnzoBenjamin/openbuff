import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  rehearseMemoryV7ToV8SiblingUpgradeAndRollback,
  verifyShadowReaderParity,
} from '../../cli/src/services/memory-v2/intelligence-migration'
import { closeIndexStorage } from '../../packages/indexer/src/durable-index-store'
import { IndexManager } from '../../packages/indexer/src/index-manager'
import {
  diagnoseIndexLock,
  recoverIndexLock,
} from '../../packages/indexer/src/index-store'
import { buildMetadataIndex } from '../../packages/indexer/src/metadata-indexer'
import { queryIndex } from '../../packages/indexer/src/query'
import { openRepositoryIntelligenceV2Client } from '../../packages/indexer/src/repository-service-client'
import {
  incidentSuiteId,
  recordIncidentInventory,
  reproductionFile,
} from './incident-inventory'
import {
  computeBundleChecksum,
  ContractCaseResultSchema,
  IntelligenceRunBundleSchema,
  makeRunMetadata,
  redactSensitiveText,
  writePrivateBundleFile,
  type ContractBackend,
  type ContractCaseResult,
} from './schemas'

function resolveNativeBinary(
  repoRoot: string,
  buildIfMissing = false,
): string | null {
  const explicit = process.env.OPENBUFF_INTELLIGENCE_BINARY
  if (explicit) {
    if (!path.isAbsolute(explicit) || !fs.lstatSync(explicit).isFile())
      throw new Error('Contracts require an absolute regular native binary')
    return explicit
  }
  const file =
    process.platform === 'win32'
      ? 'openbuff-intelligence.exe'
      : 'openbuff-intelligence'
  const releasePath = path.join(repoRoot, 'rust/target/release', file)
  const debugPath = path.join(repoRoot, 'rust/target/debug', file)
  if (fs.existsSync(releasePath)) return releasePath
  if (fs.existsSync(debugPath)) return debugPath
  if (buildIfMissing) {
    const build = spawnSync(
      'cargo',
      [
        'build',
        '--manifest-path',
        path.join(repoRoot, 'rust/Cargo.toml'),
        '--release',
        '--locked',
        '-p',
        'openbuff-intelligence',
      ],
      { cwd: repoRoot, stdio: 'pipe', encoding: 'utf8' },
    )
    if (build.status === 0 && fs.existsSync(releasePath)) {
      return releasePath
    }
  }
  return null
}

async function timeCase(
  caseId: string,
  backend: ContractBackend,
  fn: () => Promise<Record<string, unknown> | void>,
): Promise<ContractCaseResult> {
  const t0 = performance.now()
  try {
    const details = (await fn()) ?? undefined
    return ContractCaseResultSchema.parse({
      caseId,
      backend,
      passed: true,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      ...(details ? { details } : {}),
    })
  } catch (err) {
    return ContractCaseResultSchema.parse({
      caseId,
      backend,
      passed: false,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      error: redactSensitiveText(
        err instanceof Error ? err.message : String(err),
      ).slice(0, 1000),
    })
  }
}

function seedFixtureWorkspace(dir: string): void {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'contract-fixture',
        scripts: { test: 'bun test', typecheck: 'tsc --noEmit' },
      },
      null,
      2,
    ),
    'utf8',
  )
  fs.writeFileSync(
    path.join(dir, 'src/invoice.ts'),
    `export function calculateInvoiceTotal(cents: number): number {\n  return cents\n}\n`,
    'utf8',
  )
  fs.writeFileSync(
    path.join(dir, 'src/checkout.ts'),
    `import { calculateInvoiceTotal } from './invoice'\nexport function runCheckout(v: number) {\n  return calculateInvoiceTotal(v)\n}\n`,
    'utf8',
  )
  fs.writeFileSync(
    path.join(dir, 'docs/runbook.md'),
    `# Billing Runbook\n\nExplains calculateInvoiceTotal validation and recovery.\n`,
    'utf8',
  )
  fs.writeFileSync(
    path.join(dir, '.env'),
    `OPENAI_API_KEY=sk-secret-do-not-index-12345678901234567890\n`,
    'utf8',
  )
}

export async function runContracts(
  runId = `contracts-${Date.now()}`,
  options?: {
    outDir?: string
    skipSubprocessSuite?: boolean
    buildNativeIfMissing?: boolean
    releaseCandidate?: {
      product: 'cli' | 'sdk'
      target: string
      archive: string
      archiveSha256: string
      consumerSmoke?: 'packaged-cli-native-passed'
    }
  },
) {
  const repoRoot = path.resolve(import.meta.dir, '../..')
  const nativeBin = resolveNativeBinary(
    repoRoot,
    options?.buildNativeIfMissing ?? false,
  )
  const nativeSha256 = nativeBin
    ? createHash('sha256').update(fs.readFileSync(nativeBin)).digest('hex')
    : undefined
  const cases: ContractCaseResult[] = []

  // 1. Incident reproductions suite (ts-sqlite + runtime + CLI SQLite)
  if (!options?.skipSubprocessSuite) {
    cases.push(
      await timeCase(incidentSuiteId, 'ts-sqlite', async () => {
        const directory = fs.mkdtempSync(
          path.join(os.tmpdir(), 'openbuff-incident-report-'),
        )
        const report = path.join(directory, 'junit.xml')
        try {
          const proc = spawnSync(
            process.execPath,
            [
              '--no-env-file',
              '--no-install',
              'test',
              '--isolate',
              '--reporter=junit',
              `--reporter-outfile=${report}`,
              `./${reproductionFile}`,
            ],
            { cwd: repoRoot, encoding: 'utf8', timeout: 120_000 },
          )
          if (proc.error) throw proc.error
          if (proc.status !== 0)
            throw new Error(
              proc.stderr || proc.stdout || 'reproductions failed',
            )
          return recordIncidentInventory(fs.readFileSync(report, 'utf8'))
        } finally {
          fs.rmSync(directory, { recursive: true, force: true })
        }
      }),
    )
  }

  // 2. Cross-backend query parity + secret/poisoning denylist (ts-embedded)
  cases.push(
    await timeCase('cross-backend-query-parity', 'ts-embedded', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-c-emb-'))
      try {
        seedFixtureWorkspace(dir)
        const index = await buildMetadataIndex(dir)
        const searchHits = queryIndex(index, 'calculateInvoiceTotal', {
          limit: 5,
          fileTypes: ['ts'],
        })
        if (!searchHits.some((h) => h.path === 'src/invoice.ts')) {
          throw new Error('ts-embedded missed src/invoice.ts')
        }
        const explainHits = queryIndex(index, 'calculateInvoiceTotal', {
          mode: 'explain',
          limit: 5,
        })
        if (!explainHits[0]?.provenance) {
          throw new Error('ts-embedded explain missing structured provenance')
        }
        const refHits = queryIndex(index, '', {
          mode: 'references',
          from: 'src/invoice.ts',
        })
        if (!refHits.some((h) => h.path === 'src/checkout.ts')) {
          throw new Error('ts-embedded references missed src/checkout.ts')
        }
        const cmdHits = queryIndex(index, 'test typecheck', {
          mode: 'commands',
        })
        if (!cmdHits.some((h) => h.path === 'package.json')) {
          throw new Error('ts-embedded commands missed package.json')
        }
        const envHits = queryIndex(index, 'OPENAI_API_KEY', { limit: 10 })
        if (envHits.some((h) => h.path === '.env')) {
          throw new Error('ts-embedded indexed sensitive .env file')
        }
        return { modesVerified: 4, secretExcluded: true }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }),
  )

  // 3. Cross-backend query parity + one-file edit & burst + lock recovery (ts-sqlite / IndexManager)
  cases.push(
    await timeCase('cross-backend-query-parity', 'ts-sqlite', async () => {
      const dir = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-c-sql-')),
      )
      try {
        seedFixtureWorkspace(dir)
        const manager = IndexManager.getInstance(dir, { enabled: true })
        manager.ensureBuilt()
        await manager.waitUntilReady(15_000)

        const searchRes = manager.query('calculateInvoiceTotal', {
          limit: 5,
          fileTypes: ['ts'],
        })
        if (!searchRes.results.some((r) => r.path === 'src/invoice.ts')) {
          throw new Error('ts-sqlite missed src/invoice.ts')
        }
        const envRes = manager.query('OPENAI_API_KEY', { limit: 10 })
        if (envRes.results.some((r) => r.path === '.env')) {
          throw new Error('ts-sqlite exposed .env')
        }

        // One-file edit + immediate deletion masking
        fs.writeFileSync(
          path.join(dir, 'src/burst_new.ts'),
          'export const BURST_ORACLE_SYMBOL = 42\n',
          'utf8',
        )
        fs.unlinkSync(path.join(dir, 'docs/runbook.md'))
        manager.markPathsChanged({
          changedPaths: ['src/burst_new.ts'],
          deletedPaths: ['docs/runbook.md'],
          complete: true,
        })
        // Before rebuild finishes, deleted path must already be masked from query()!
        const preRebuild = manager.query('Billing Runbook', { limit: 5 })
        if (preRebuild.results.some((r) => r.path === 'docs/runbook.md')) {
          throw new Error('ts-sqlite leaked deleted path before rebuild')
        }
        manager.ensureBuilt()
        await manager.waitUntilReady(15_000)
        const postRebuild = manager.query('BURST_ORACLE_SYMBOL', { limit: 5 })
        if (!postRebuild.results.some((r) => r.path === 'src/burst_new.ts')) {
          throw new Error('ts-sqlite missed incremental file src/burst_new.ts')
        }

        return { incrementalEdit: true, tombstoneMasking: true }
      } finally {
        await closeIndexStorage(dir)
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }),
  )

  cases.push(
    await timeCase('upgrade-and-rollback-safety', 'ts-sqlite', async () => {
      const dir = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-c-lock-')),
      )
      try {
        const cacheDir = path.join(dir, '.codebuff-index')
        fs.mkdirSync(cacheDir, { recursive: true })
        fs.writeFileSync(
          path.join(cacheDir, '.openbuff-index.lock'),
          `99999999:dead-contract-owner\n${Date.now() - 20_000}\n`,
          'utf8',
        )
        const diag = await diagnoseIndexLock(dir)
        if (!diag.recoverable || !diag.receipt) {
          throw new Error('Expected recoverable dead-owner receipt')
        }
        const refused = await recoverIndexLock(dir, 'forged-receipt')
        if (refused.recovered) {
          throw new Error('Forged lock receipt must be refused')
        }
        const recovered = await recoverIndexLock(dir, diag.receipt)
        if (!recovered.recovered || !recovered.recoveryRecordPath) {
          throw new Error('Valid v2 receipt recovery failed')
        }
        return { receiptVerified: true }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }),
  )

  // 4. G1 Memory schema 7 -> 8 sibling staging (250-batch), legacy fail-closed, rollback delta replay & second upgrade
  cases.push(
    await timeCase(
      'memory-v7-v8-upgrade-rollback-drill',
      'ts-sqlite',
      async () => {
        const dir = fs.realpathSync(
          fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-c-g1-')),
        )
        try {
          const report = await rehearseMemoryV7ToV8SiblingUpgradeAndRollback(dir)
          if (
            report.upgradedSchemaVersion !== 8 ||
            !report.oldV7ReaderFailedClosedOnV8 ||
            !report.rollbackVisibilityVerified ||
            report.secondUpgradeSchemaVersion !== 8
          ) {
            throw new Error('G1 v7->v8 upgrade/rollback drill invariant failed')
          }
          return {
            stagedBatchesProcessed: report.stagedBatchesProcessed,
            secondUpgradeEventCount: report.secondUpgradeEventCount,
          }
        } finally {
          fs.rmSync(dir, { recursive: true, force: true })
        }
      },
    ),
  )

  // 5. G3 Shadow reader parity across embedded, normalized, and native v2
  cases.push(
    await timeCase('shadow-reader-parity', 'ts-sqlite', async () => {
      const ws = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-c-shadow-')),
      )
      try {
        seedFixtureWorkspace(ws)
        const parity = await verifyShadowReaderParity(ws, {
          nativeExecutable: nativeBin,
        })
        return {
          secretExcludedAll: parity.secretExcludedAll,
          referencesMatchedAll: parity.referencesMatchedAll,
          commandsMatchedAll: parity.commandsMatchedAll,
          nativeChecked: parity.nativePaths !== null,
        }
      } finally {
        fs.rmSync(ws, { recursive: true, force: true })
      }
    }),
  )

  // 6. L1-L3 Six-layer round-trip, >10k durability, outbox poison quarantine, and actor isolation
  if (!options?.skipSubprocessSuite) {
    cases.push(
      await timeCase(
        'six-layer-round-trip-poison-and-actor-isolation',
        'ts-sqlite',
        async () => {
          const proc = spawnSync(
            'bun',
            [
              'test',
              '--preload',
              './scripts/preload-opentui.ts',
              '--isolate',
              './src/services/memory-v2/__tests__/six-layer-memory-l1-l3.test.ts',
            ],
            { cwd: path.join(repoRoot, 'cli'), encoding: 'utf8' },
          )
          if (proc.status !== 0) {
            throw new Error(
              proc.stderr || proc.stdout || 'six-layer L1-L3 suite failed',
            )
          }
          return { exitCode: 0 }
        },
      ),
    )
  }

  // 7. Rust native daemon v2 contract cases
  if (nativeBin) {
    cases.push(
      await timeCase('cross-backend-query-parity', 'rust-native', async () => {
        const wsDir = fs.realpathSync(
          fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-c-rust-ws-')),
        )
        const svcDir = fs.mkdtempSync(
          path.join(os.tmpdir(), 'openbuff-c-rust-svc-'),
        )
        fs.chmodSync(svcDir, 0o700)
        try {
          seedFixtureWorkspace(wsDir)
          const client = await openRepositoryIntelligenceV2Client({
            directory: svcDir,
            executable: nativeBin,
            canonicalRoot: wsDir,
            repositoryId: 'contract-repo',
            worktreeId: 'wt-1',
          })
          try {
            const rec = await client.reconcile()
            if (!rec.committed) throw new Error('rust-native reconcile did not commit')

            const explain = (await client.query({
              mode: 'explain',
              query: 'calculateInvoiceTotal',
              limit: 5,
            })) as {
              results: Array<{
                path: string
                explain?: { eligibility: string }
              }>
            }
            if (!explain.results.some((r) => r.path === 'src/invoice.ts')) {
              throw new Error('rust-native explain missed src/invoice.ts')
            }
            const refs = (await client.query({
              mode: 'references',
              from: 'src/invoice.ts',
              query: 'calculateInvoiceTotal',
              limit: 5,
            })) as { results: Array<{ path: string }> }
            if (!refs.results.some((r) => r.path === 'src/checkout.ts')) {
              throw new Error('rust-native references missed src/checkout.ts')
            }
            const envCheck = (await client.query({
              mode: 'search',
              query: 'OPENAI_API_KEY',
              limit: 10,
            })) as { results: Array<{ path: string }> }
            if (envCheck.results.some((r) => r.path === '.env')) {
              throw new Error('rust-native indexed sensitive .env file')
            }

            // Draft isolation + burst mutations + zero hydrations
            await client.applyMutations({
              editorDrafts: [
                {
                  bufferId: 'b-contract',
                  path: 'src/invoice.ts',
                  revision: 2,
                  content: 'export function isolatedDraftSymbol() {}\n',
                },
              ],
            })
            const unauthDraft = (await client.query({
              mode: 'search',
              query: 'isolatedDraftSymbol',
            })) as { results: unknown[] }
            if (unauthDraft.results.length !== 0) {
              throw new Error('rust-native leaked unsaved editor draft')
            }
            const { metrics } = await client.getStatus()
            if (
              !metrics || typeof metrics !== 'object' || !('fullGraphHydrations' in metrics) ||
              metrics.fullGraphHydrations !== 0 ||
              client.clientMetrics().fullGraphHydrations !== 0
            ) {
              throw new Error('fullGraphHydrations must remain 0')
            }

            return {
              generation: rec.generation,
              fullGraphHydrations: metrics.fullGraphHydrations,
              draftIsolated: true,
            }
          } finally {
            try {
              await client.shutdown()
            } finally {
              await client.close()
            }
          }
        } finally {
          fs.rmSync(wsDir, { recursive: true, force: true })
          fs.rmSync(svcDir, { recursive: true, force: true })
        }
      }),
    )
  } else {
    cases.push(
      ContractCaseResultSchema.parse({
        caseId: 'cross-backend-query-parity',
        backend: 'rust-native',
        passed: false,
        durationMs: 0,
        error: 'openbuff-intelligence native binary not built',
      }),
    )
  }

  if (
    nativeBin &&
    createHash('sha256').update(fs.readFileSync(nativeBin)).digest('hex') !==
      nativeSha256
  )
    throw new Error('Native executable changed during contracts')
  const passed = cases.length > 0 && cases.every((c) => c.passed)
  const payload = {
    ...(nativeSha256 && { nativeBinarySha256: nativeSha256 }),
    ...(options?.releaseCandidate && {
      releaseCandidate: options.releaseCandidate,
    }),
    subprocessSuiteIncluded: !options?.skipSubprocessSuite,
    totalCases: cases.length,
    passedCases: cases.filter((c) => c.passed).length,
    backendsCovered: [...new Set(cases.map((c) => c.backend))],
    cases,
  }

  const meta = {
    ...makeRunMetadata('contracts', runId),
    status: passed ? 'passed' : 'failed',
  }
  const bundle = IntelligenceRunBundleSchema.parse({
    ...meta,
    checksum: computeBundleChecksum(payload, meta.commit, 'contracts', meta),
    payload,
  })

  const outDir = options?.outDir ?? path.join(import.meta.dir, 'results', runId)
  const outPath = writePrivateBundleFile(outDir, 'contracts.json', bundle)
  console.log(`[intelligence:contracts] ${bundle.status} -> ${outPath}`)
  if (!passed && import.meta.main) {
    process.exit(1)
  }
  return bundle
}

function parseContractsCliArgs(argv: string[]): {
  outDir?: string
  skipSubprocessSuite: boolean
} {
  let outDir: string | undefined
  let skipSubprocessSuite = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--out-dir' || arg === '--dir') {
      const val = argv[++i]
      if (!val || val.startsWith('--')) {
        throw new Error(`${arg} requires a directory argument`)
      }
      outDir = path.resolve(val)
    } else if (arg === '--skip-subprocess-suite') {
      skipSubprocessSuite = true
    } else {
      throw new Error(`Unsupported flag for intelligence:contracts: ${arg}`)
    }
  }
  return { outDir, skipSubprocessSuite }
}

if (import.meta.main) {
  try {
    const cliOpts = parseContractsCliArgs(process.argv.slice(2))
    await runContracts(undefined, {
      ...cliOpts,
      buildNativeIfMissing: true,
    })
  } catch (err) {
    console.error(
      `[intelligence:contracts] ${err instanceof Error ? err.message : String(err)}`,
    )
    process.exit(1)
  }
}
