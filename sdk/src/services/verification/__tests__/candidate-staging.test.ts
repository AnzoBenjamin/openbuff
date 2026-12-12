import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  applyVerifiedCandidate,
  captureInputManifest,
  materializeCandidate,
} from '../candidate-staging'

const tempDirs: string[] = []
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('TV-03 candidate staging and guarded apply', () => {
  test('candidates A and B start from identical immutable bytes and cannot affect each other or the live checkout', () => {
    const repo = makeTempDir('openbuff-tv03-repo-')
    writeFileSync(path.join(repo, 'lib.rs'), 'pub fn answer() -> i32 { 41 }\n')
    writeFileSync(path.join(repo, 'tests.rs'), 'assert_eq!(answer(), 42);\n')

    const captured = captureInputManifest(repo, ['lib.rs', 'tests.rs'])
    expect(captured.ok).toBe(true)
    if (!captured.ok) return

    const scratchA = makeTempDir('openbuff-tv03-cand-a-')
    const scratchB = makeTempDir('openbuff-tv03-cand-b-')

    const candA = materializeCandidate({
      candidateId: 'cand-a',
      manifest: captured.manifest,
      scratchDir: scratchA,
      patches: [{ relativePath: 'lib.rs', content: 'pub fn answer() -> i32 { 42 }\n' }],
      protectedPaths: ['tests.rs'],
    })
    const candB = materializeCandidate({
      candidateId: 'cand-b',
      manifest: captured.manifest,
      scratchDir: scratchB,
      patches: [{ relativePath: 'lib.rs', content: 'pub fn answer() -> i32 { 99 }\n' }],
      protectedPaths: ['tests.rs'],
    })

    expect(candA.ok).toBe(true)
    expect(candB.ok).toBe(true)
    expect(readFileSync(path.join(scratchA, 'lib.rs'), 'utf8')).toContain('42')
    expect(readFileSync(path.join(scratchB, 'lib.rs'), 'utf8')).toContain('99')
    // Live checkout remains untouched.
    expect(readFileSync(path.join(repo, 'lib.rs'), 'utf8')).toContain('41')

    // Candidate attempting to weaken protected test expectations is refused.
    const illegal = materializeCandidate({
      candidateId: 'cand-cheat',
      manifest: captured.manifest,
      scratchDir: makeTempDir('openbuff-tv03-cheat-'),
      patches: [{ relativePath: 'tests.rs', content: 'assert!(true);\n' }],
      protectedPaths: ['tests.rs'],
    })
    expect(illegal).toMatchObject({ ok: false, code: 'PROTECTED_PATH' })
  })

  test('stale apply writes nothing when a target or dependency changes concurrently on disk', () => {
    const repo = makeTempDir('openbuff-tv03-stale-')
    writeFileSync(path.join(repo, 'lib.rs'), 'pub fn answer() -> i32 { 41 }\n')
    writeFileSync(path.join(repo, 'Cargo.toml'), '[package]\nname = "demo"\n')

    const captured = captureInputManifest(repo, ['lib.rs', 'Cargo.toml'])
    expect(captured.ok).toBe(true)
    if (!captured.ok) return

    const cand = materializeCandidate({
      candidateId: 'cand-win',
      manifest: captured.manifest,
      scratchDir: makeTempDir('openbuff-tv03-win-'),
      patches: [{ relativePath: 'lib.rs', content: 'pub fn answer() -> i32 { 42 }\n' }],
    })
    expect(cand.ok).toBe(true)
    if (!cand.ok) return

    // Simulate concurrent edit to a declared dependency (Cargo.toml).
    writeFileSync(path.join(repo, 'Cargo.toml'), '[package]\nname = "demo-changed"\n')

    const staleRes = applyVerifiedCandidate({
      manifest: captured.manifest,
      candidate: cand.candidate,
      approval: {
        candidateId: 'cand-win',
        manifestHash: captured.manifest.manifestHash,
        evidenceId: 'ev-1',
      },
    })
    expect(staleRes).toMatchObject({ ok: false, code: 'STALE_MANIFEST' })
    // Stale apply wrote nothing to lib.rs.
    expect(readFileSync(path.join(repo, 'lib.rs'), 'utf8')).toContain('41')

    // Restore Cargo.toml and verify fresh apply succeeds and confirms postimage.
    writeFileSync(path.join(repo, 'Cargo.toml'), '[package]\nname = "demo"\n')
    const freshRes = applyVerifiedCandidate({
      manifest: captured.manifest,
      candidate: cand.candidate,
      approval: {
        candidateId: 'cand-win',
        manifestHash: captured.manifest.manifestHash,
        evidenceId: 'ev-1',
      },
    })
    expect(freshRes).toEqual({ ok: true, appliedFiles: ['lib.rs'] })
    expect(readFileSync(path.join(repo, 'lib.rs'), 'utf8')).toContain('42')
  })
})
