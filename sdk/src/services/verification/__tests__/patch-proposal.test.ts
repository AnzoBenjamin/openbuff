import { createHash } from 'node:crypto'
import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  PATCH_PROPOSAL_SCHEMA_VERSION,
  validatePatchProposal,
  type PatchProposal,
} from '@codebuff/common/types/patch-proposal'

import { captureInputManifest } from '../candidate-staging'
import {
  createProposalProfileGuard,
  verifyAndMaterializePatchProposal,
} from '../patch-proposal'

const tempDirs: string[] = []
const makeTempDir = (prefix = 'openbuff-tv05b-proposal-') => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const sha256 = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex')

describe('TV-05b read-only proposal profile and PatchProposal verification', () => {
  test('proposal profile guard allows bounded approved reads and denies writes, terminal, delegation, execution, and tool expansion', () => {
    const guard = createProposalProfileGuard({
      approvedReadPaths: ['src/lib.rs', 'Cargo.toml'],
      maxToolCalls: 4,
      maxReadBytes: 1024,
    })

    // Allowed bounded source & evidence reads
    expect(
      guard.admitToolCall({
        toolName: 'read_files',
        requestedPaths: ['src/lib.rs'],
        estimatedReadBytes: 256,
      }),
    ).toEqual({ allowed: true })
    expect(
      guard.admitToolCall({
        toolName: 'read_verification_result',
        estimatedReadBytes: 128,
      }),
    ).toEqual({ allowed: true })

    // Denied: write tools
    expect(guard.admitToolCall({ toolName: 'edit_transaction' })).toMatchObject({
      allowed: false,
      code: 'WRITE_DENIED',
    })
    expect(guard.admitToolCall({ toolName: 'write_file' })).toMatchObject({
      allowed: false,
      code: 'WRITE_DENIED',
    })

    // Denied: terminal
    expect(guard.admitToolCall({ toolName: 'run_terminal_command' })).toMatchObject({
      allowed: false,
      code: 'TERMINAL_DENIED',
    })

    // Denied: nested delegation / child escape
    expect(guard.admitToolCall({ toolName: 'spawn_agents' })).toMatchObject({
      allowed: false,
      code: 'DELEGATION_DENIED',
    })
    expect(
      guard.admitToolCall({ toolName: 'read_files', nestedDelegation: true }),
    ).toMatchObject({
      allowed: false,
      code: 'DELEGATION_DENIED',
    })

    // Denied: implicit execution & unknown tool expansion
    expect(guard.admitToolCall({ toolName: 'verify_project' })).toMatchObject({
      allowed: false,
      code: 'EXECUTION_DENIED',
    })
    expect(guard.admitToolCall({ toolName: 'enable_unlisted_tool' })).toMatchObject({
      allowed: false,
      code: 'TOOL_EXPANSION_DENIED',
    })

    // Denied: out-of-scope file read
    expect(
      guard.admitToolCall({
        toolName: 'read_files',
        requestedPaths: ['secrets/.env'],
      }),
    ).toMatchObject({
      allowed: false,
      code: 'PATH_OUT_OF_SCOPE',
    })

    // Denied: read byte budget exceeded
    expect(
      guard.admitToolCall({
        toolName: 'read_files',
        requestedPaths: ['Cargo.toml'],
        estimatedReadBytes: 900,
      }),
    ).toMatchObject({
      allowed: false,
      code: 'BUDGET_EXCEEDED',
    })
  })

  test('verifies a valid PatchProposal in scratch, recomputes diff/hashes, and keeps live checkout untouched', () => {
    const repo = makeTempDir('openbuff-tv05b-repo-')
    const scratch = makeTempDir('openbuff-tv05b-scratch-')
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
    const original = 'pub fn add(a: i32, b: i32) -> i32 {\n    a - b\n}\n'
    const fixed = 'pub fn add(a: i32, b: i32) -> i32 {\n    a + b\n}\n'
    const protectedTest = '#[test]\nfn adds() { assert_eq!(add(1, 2), 3); }\n'
    fs.writeFileSync(path.join(repo, 'src/lib.rs'), original)
    fs.writeFileSync(path.join(repo, 'src/lib_test.rs'), protectedTest)

    const captured = captureInputManifest(repo, ['src/lib.rs', 'src/lib_test.rs'])
    expect(captured.ok).toBe(true)
    if (!captured.ok) return

    const proposal: PatchProposal = {
      schemaVersion: PATCH_PROPOSAL_SCHEMA_VERSION,
      proposalId: 'prop-1',
      basisId: captured.manifest.manifestHash,
      hypothesis: 'Replace subtraction with addition in add().',
      diagnosticIds: ['diag-add-1'],
      authorizedPaths: ['src/lib.rs'],
      edits: [
        {
          path: 'src/lib.rs',
          preimageSha256: sha256(original),
          expectedPostimageSha256: sha256(fixed),
          replacement: fixed,
        },
      ],
      tradeOffs: ['Minimal 1-line fix; no API impact.'],
    }

    const res = verifyAndMaterializePatchProposal({
      proposal,
      manifest: captured.manifest,
      expectedBasisId: captured.manifest.manifestHash,
      authorizedPaths: ['src/lib.rs'],
      protectedPaths: ['src/lib_test.rs'],
      scratchRoot: scratch,
    })

    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.verified.liveCheckoutUntouched).toBe(true)
    expect(res.verified.edits[0]!.postimageSha256).toBe(sha256(fixed))
    expect(res.verified.edits[0]!.unifiedDiff).toContain('-    a - b')
    expect(res.verified.edits[0]!.unifiedDiff).toContain('+    a + b')
    // Live file must remain completely untouched!
    expect(fs.readFileSync(path.join(repo, 'src/lib.rs'), 'utf8')).toBe(original)
  })

  test('rejects forged basis, protected test edits, overlapping edits, tampered postimage, and oversized patches', () => {
    const repo = makeTempDir('openbuff-tv05b-neg-')
    const scratch = makeTempDir('openbuff-tv05b-neg-scratch-')
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
    const original = 'export const x = 1\n'
    const fixed = 'export const x = 2\n'
    const testFile = 'expect(x).toBe(2)\n'
    fs.writeFileSync(path.join(repo, 'src/a.ts'), original)
    fs.writeFileSync(path.join(repo, 'src/a.test.ts'), testFile)

    const captured = captureInputManifest(repo, ['src/a.ts', 'src/a.test.ts'])
    expect(captured.ok).toBe(true)
    if (!captured.ok) return

    const baseProposal: PatchProposal = {
      schemaVersion: PATCH_PROPOSAL_SCHEMA_VERSION,
      proposalId: 'prop-neg',
      basisId: captured.manifest.manifestHash,
      hypothesis: 'Fix constant.',
      diagnosticIds: ['d1'],
      authorizedPaths: ['src/a.ts'],
      edits: [
        {
          path: 'src/a.ts',
          preimageSha256: sha256(original),
          expectedPostimageSha256: sha256(fixed),
          replacement: fixed,
        },
      ],
      tradeOffs: ['None'],
    }

    // 1. Forged basisId
    expect(
      validatePatchProposal(
        { ...baseProposal, basisId: 'f'.repeat(64) },
        { expectedBasisId: captured.manifest.manifestHash, authorizedPaths: ['src/a.ts'] },
      ),
    ).toMatchObject({ ok: false, code: 'BASIS_MISMATCH' })

    // 2. Protected test edit
    expect(
      validatePatchProposal(
        {
          ...baseProposal,
          authorizedPaths: ['src/a.ts', 'src/a.test.ts'],
          edits: [
            {
              path: 'src/a.test.ts',
              preimageSha256: sha256(testFile),
              expectedPostimageSha256: sha256('expect(x).toBe(1)\n'),
              replacement: 'expect(x).toBe(1)\n',
            },
          ],
        },
        {
          expectedBasisId: captured.manifest.manifestHash,
          authorizedPaths: ['src/a.ts', 'src/a.test.ts'],
          protectedPaths: ['src/a.test.ts'],
        },
      ),
    ).toMatchObject({ ok: false, code: 'PROTECTED_PATH' })

    // 3. Overlapping / duplicate edits to same path
    expect(
      validatePatchProposal(
        { ...baseProposal, edits: [baseProposal.edits[0]!, baseProposal.edits[0]!] },
        { expectedBasisId: captured.manifest.manifestHash, authorizedPaths: ['src/a.ts'] },
      ),
    ).toMatchObject({ ok: false, code: 'OVERLAPPING_EDIT' })

    // 4. Oversized patch
    expect(
      validatePatchProposal(baseProposal, {
        expectedBasisId: captured.manifest.manifestHash,
        authorizedPaths: ['src/a.ts'],
        limits: { maxBytesPerEdit: 4 },
      }),
    ).toMatchObject({ ok: false, code: 'SIZE_EXCEEDED' })

    // 5. Tampered expectedPostimageSha256 caught during scratch recomputation
    expect(
      verifyAndMaterializePatchProposal({
        proposal: {
          ...baseProposal,
          edits: [{ ...baseProposal.edits[0]!, expectedPostimageSha256: '0'.repeat(64) }],
        },
        manifest: captured.manifest,
        expectedBasisId: captured.manifest.manifestHash,
        authorizedPaths: ['src/a.ts'],
        scratchRoot: scratch,
      }),
    ).toMatchObject({ ok: false, code: 'POSTIMAGE_MISMATCH' })

    // 6. Stale / forged preimageSha256 caught before scratch write
    expect(
      verifyAndMaterializePatchProposal({
        proposal: {
          ...baseProposal,
          edits: [{ ...baseProposal.edits[0]!, preimageSha256: '1'.repeat(64) }],
        },
        manifest: captured.manifest,
        expectedBasisId: captured.manifest.manifestHash,
        authorizedPaths: ['src/a.ts'],
        scratchRoot: scratch,
      }),
    ).toMatchObject({ ok: false, code: 'PREIMAGE_MISMATCH' })
  })
})
