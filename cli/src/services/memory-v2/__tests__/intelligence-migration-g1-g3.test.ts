import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { BunSQLiteMemoryRepository } from '../bun-sqlite-memory-repository'
import {
  inventoryIntelligenceStores,
  rehearseMemoryV7ToV8SiblingUpgradeAndRollback,
  verifyShadowReaderParity,
} from '../intelligence-migration'

describe('G1 & G3 intelligence store inventory, v7->v8 sibling upgrade/rollback drill, and shadow parity', () => {
  const tempDirs: string[] = []

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return fs.realpathSync(dir)
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('inventoryIntelligenceStores detects distinct store classes, schema, v1 marker, and headroom without merging', async () => {
    const root = makeTempDir('openbuff-g1-inv-')
    fs.mkdirSync(path.join(root, '.openbuff', 'memory', 'records'), {
      recursive: true,
      mode: 0o700,
    })
    fs.mkdirSync(path.join(root, '.codebuff-index'), { recursive: true })
    fs.writeFileSync(
      path.join(root, '.openbuff', 'memory', 'project-memory.json'),
      '{"entries":[]}\n',
      'utf8',
    )
    const opened = await BunSQLiteMemoryRepository.open({
      repositoryRoot: root,
    })
    expect(opened.status).toBe('ok')
    if (opened.status === 'ok') {
      await opened.repository.close()
    }

    const inv = await inventoryIntelligenceStores(root, {
      minHeadroomBytes: 1024,
    })
    expect(inv.sufficientHeadroom).toBe(true)
    const authSqlite = inv.stores.find(
      (s) => s.kind === 'authority-bound-sqlite',
    )
    expect(authSqlite?.exists).toBe(true)
    expect(authSqlite?.schemaVersion).toBe(8)
    const nodeDir = inv.stores.find((s) => s.kind === 'node-directory-records')
    expect(nodeDir?.exists).toBe(true)
    const legacyJson = inv.stores.find(
      (s) => s.relativePath === '.openbuff/memory/project-memory.json',
    )
    expect(legacyJson?.exists).toBe(true)
  })

  test('rehearseMemoryV7ToV8SiblingUpgradeAndRollback stages 250-event batches, fails legacy v7 closed, and replays post-upgrade delta on rollback + second upgrade', async () => {
    const root = makeTempDir('openbuff-g1-drill-')
    const report = await rehearseMemoryV7ToV8SiblingUpgradeAndRollback(root)
    expect(report.initialSchemaVersion).toBe(7)
    expect(report.upgradedSchemaVersion).toBe(8)
    expect(report.preUpgradeEventCount).toBe(262)
    expect(report.stagedBatchesProcessed).toBe(2)
    expect(report.v1ImportMarkerPreserved).toBe(true)
    expect(report.oldV7ReaderFailedClosedOnV8).toBe(true)
    expect(report.postUpgradeDeltaReplayedCount).toBe(2)
    expect(report.rollbackVisibilityVerified).toBe(true)
    expect(report.secondUpgradeSchemaVersion).toBe(8)
    expect(report.secondUpgradeEventCount).toBe(264)
    expect(report.backupSha256).toHaveLength(64)
  })

  test('verifyShadowReaderParity confirms embedded, normalized, and native v2 parity on frozen snapshot', async () => {
    const ws = makeTempDir('openbuff-g3-shadow-')
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true })
    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify({
        name: 'shadow-fixture',
        scripts: { test: 'bun test', typecheck: 'tsc --noEmit' },
      }),
      'utf8',
    )
    fs.writeFileSync(
      path.join(ws, 'src/invoice.ts'),
      'export function calculateInvoiceTotal(n: number) { return n }\n',
      'utf8',
    )
    fs.writeFileSync(
      path.join(ws, 'src/checkout.ts'),
      "import { calculateInvoiceTotal } from './invoice'\nexport const x = calculateInvoiceTotal(1)\n",
      'utf8',
    )
    fs.writeFileSync(
      path.join(ws, '.env'),
      'OPENAI_API_KEY=sk-secret-shadow-do-not-leak-1234567890\n',
      'utf8',
    )

    const repoRoot = path.resolve(import.meta.dir, '../../../../..')
    const releaseBin = path.join(
      repoRoot,
      'rust/target/release/openbuff-intelligence',
    )
    const debugBin = path.join(
      repoRoot,
      'rust/target/debug/openbuff-intelligence',
    )
    const nativeExecutable = fs.existsSync(releaseBin)
      ? releaseBin
      : fs.existsSync(debugBin)
        ? debugBin
        : null

    const parity = await verifyShadowReaderParity(ws, { nativeExecutable })
    expect(parity.embeddedPaths).toContain('src/invoice.ts')
    expect(parity.normalizedPaths).toContain('src/invoice.ts')
    if (nativeExecutable && process.platform !== 'win32') {
      expect(parity.nativePaths).toContain('src/invoice.ts')
    }
    expect(parity.secretExcludedAll).toBe(true)
    expect(parity.referencesMatchedAll).toBe(true)
    expect(parity.commandsMatchedAll).toBe(true)
  })
})
