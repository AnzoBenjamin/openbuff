import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { TOOLCHAIN_VERIFICATION_SCHEMA_VERSION } from '@codebuff/common/types/toolchain-verification'
import {
  getVerificationSupportRow,
  VERIFICATION_SUPPORT_MATRIX,
} from '@codebuff/common/util/verification-support-matrix'

import {
  createSqliteVerificationEvidenceStore,
  VERIFICATION_STORE_SCHEMA_VERSION,
} from '../sqlite-evidence-store'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('TV-20a support manifest and SQLite schema migration/rollback safety', () => {
  test('support manifest publishes all 4 pilot profiles with 4 language-selection answers and rollback commands', () => {
    const ids = VERIFICATION_SUPPORT_MATRIX.map((r) => r.profileId)
    expect(ids).toEqual([
      'rust-borrow-pilot',
      'ts-public-api-pilot',
      'hdl-vcd-pilot',
      'polyglot-contract-pilot',
    ])

    for (const row of VERIFICATION_SUPPORT_MATRIX) {
      expect(row.languageSelection.toolchainAndOracle.length).toBeGreaterThan(0)
      expect(row.languageSelection.failureSurface.length).toBeGreaterThan(0)
      expect(row.languageSelection.isolationAndSafety.length).toBeGreaterThan(0)
      expect(row.languageSelection.whyThisProfile.length).toBeGreaterThan(0)
      expect(row.rollbackCommand.length).toBeGreaterThan(0)
      expect(row.requiredPredicates.length).toBeGreaterThan(0)
      expect(getVerificationSupportRow(row.profileId)).toBe(row)
    }
  })

  test('SQLite evidence store migrates v1->v2 preserving historical records, backs up state, and rejects unknown newer schema versions', () => {
    const dir = makeTempDir('tv20a-migrate-')
    const scope = { worktreeScope: '/repo/demo', sessionId: 'sess-mig' }

    // 1. Seed a valid store and record historical evidence
    const store1 = createSqliteVerificationEvidenceStore({ storageDir: dir })
    const saved = store1.save({
      scope,
      result: {
        schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
        resultId: 'hist-001',
        planId: 'plan-hist',
        adapterId: 'rust-borrow-pilot',
        adapterVersion: '1.0.0',
        toolchainVersion: 'cargo 1.80.0',
        projectRoot: '/repo/demo',
        scope: 'Cargo.toml',
        inputManifestHash: 'a'.repeat(64),
        outcome: 'pass',
        freshness: 'fresh',
        claimKind: 'check',
        parserComplete: true,
        payload: { kind: 'diagnostics', items: [], truncated: false },
        evidenceRefs: [],
      },
    })
    expect(saved.ok).toBe(true)
    store1.close()

    // 2. Back up DB and simulate older schema_version = 1
    const dbPath = path.join(dir, 'evidence-store.sqlite')
    const backupPath = path.join(dir, 'evidence-store.sqlite.bak')
    fs.copyFileSync(dbPath, backupPath)

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Database } = require('bun:sqlite') as {
      Database: new (p: string) => { run: (sql: string, ...args: unknown[]) => void; query: (sql: string) => { get: () => { value: string } }; close: () => void }
    }
    const rawDb = new Database(dbPath)
    rawDb.run(`UPDATE verification_store_meta SET value = '1' WHERE key = 'schema_version'`)
    rawDb.close()

    // 3. Reopen -> upgrades v1 -> v2 transactionally while preserving historical record
    const store2 = createSqliteVerificationEvidenceStore({ storageDir: dir })
    const read = store2.readAuthorized({ scope, resultId: 'hist-001' })
    expect(read.ok).toBe(true)
    if (read.ok) {
      expect(read.record.result.resultId).toBe('hist-001')
      expect(read.record.storeSchemaVersion).toBe(VERIFICATION_STORE_SCHEMA_VERSION)
    }
    store2.close()

    // 4. Simulate unknown future writer (schema_version = 99) -> must fail closed on open
    const futureDb = new Database(dbPath)
    futureDb.run(`UPDATE verification_store_meta SET value = '99' WHERE key = 'schema_version'`)
    futureDb.close()

    expect(() => createSqliteVerificationEvidenceStore({ storageDir: dir })).toThrow(
      /Unsupported verification store schema version 99/,
    )

    // 5. Rollback from backup restores readable historical evidence
    fs.copyFileSync(backupPath, dbPath)
    const restored = createSqliteVerificationEvidenceStore({ storageDir: dir })
    const readAfterRollback = restored.readAuthorized({ scope, resultId: 'hist-001' })
    expect(readAfterRollback.ok).toBe(true)
    restored.close()
  })
})
