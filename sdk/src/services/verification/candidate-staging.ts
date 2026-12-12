import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export type ManifestFileEntry = Readonly<{
  relativePath: string
  mode: number
  sha256: string
  bytes: Buffer
}>

export type InputManifest = Readonly<{
  projectRoot: string
  manifestHash: string
  files: readonly ManifestFileEntry[]
}>

export type CandidatePatchFile = Readonly<{
  relativePath: string
  content: string | Buffer
}>

export type MaterializedCandidate = Readonly<{
  candidateId: string
  manifestHash: string
  scratchDir: string
  patches: readonly Readonly<{
    relativePath: string
    expectedPreimageSha256: string | null
    postimageSha256: string
    bytes: Buffer
  }>[]
}>

export type CandidateApplyApproval = Readonly<{
  candidateId: string
  manifestHash: string
  evidenceId: string
}>

export type CandidateApplyResult =
  | Readonly<{
      ok: true
      appliedFiles: readonly string[]
    }>
  | Readonly<{
      ok: false
      code:
        | 'APPROVAL_MISMATCH'
        | 'STALE_MANIFEST'
        | 'STALE_PREIMAGE'
        | 'POSTIMAGE_VERIFICATION_FAILED'
      reason: string
    }>

const sha256Hex = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

function normalizeRelPath(rel: string): string | null {
  if (!rel || rel.includes('\0')) return null
  const normalized = path.posix.normalize(rel.replace(/\\/g, '/'))
  if (normalized.startsWith('/') || normalized === '..' || normalized.startsWith('../')) {
    return null
  }
  return normalized
}

/**
 * Capture an immutable input manifest of declared paths (including admitted dirty/untracked files).
 * Rejects path traversal, symlinks escaping projectRoot, or unreadable files without falling back to HEAD.
 */
export function captureInputManifest(
  projectRoot: string,
  declaredRelativePaths: readonly string[],
): { ok: true; manifest: InputManifest } | { ok: false; reason: string } {
  const canonicalRoot = realpathSync(projectRoot)
  const uniquePaths = Array.from(new Set(declaredRelativePaths)).sort((a, b) => a.localeCompare(b))
  const entries: ManifestFileEntry[] = []

  for (const rawPath of uniquePaths) {
    const rel = normalizeRelPath(rawPath)
    if (!rel) {
      return { ok: false, reason: `Unsafe or invalid manifest path: "${rawPath}".` }
    }
    const full = path.join(canonicalRoot, rel)
    try {
      const stat = lstatSync(full)
      if (stat.isSymbolicLink()) {
        const target = realpathSync(full)
        if (!target.startsWith(canonicalRoot + path.sep) && target !== canonicalRoot) {
          return { ok: false, reason: `Symlink "${rel}" escapes project root.` }
        }
      }
      if (!stat.isFile()) {
        return { ok: false, reason: `Declared input "${rel}" is not a regular file.` }
      }
      const bytes = readFileSync(full)
      entries.push(
        Object.freeze({
          relativePath: rel,
          mode: stat.mode & 0o777,
          sha256: sha256Hex(bytes),
          bytes,
        }),
      )
    } catch {
      return { ok: false, reason: `Declared input "${rel}" is missing or unreadable.` }
    }
  }

  const hash = createHash('sha256')
  for (const entry of entries) {
    hash.update(`${entry.relativePath}\0${entry.mode}\0${entry.sha256}\n`)
  }

  return {
    ok: true,
    manifest: Object.freeze({
      projectRoot: canonicalRoot,
      manifestHash: hash.digest('hex'),
      files: Object.freeze(entries),
    }),
  }
}

/**
 * Materialize an isolated candidate scratch tree from an immutable InputManifest.
 * Enforces protected paths (e.g., verifier config / protected test expectations) and keeps
 * each candidate's scratch directory completely independent of other candidates and the live checkout.
 */
export function materializeCandidate(input: {
  candidateId: string
  manifest: InputManifest
  scratchDir: string
  patches: readonly CandidatePatchFile[]
  protectedPaths?: readonly string[]
}): { ok: true; candidate: MaterializedCandidate } | { ok: false; code: 'PROTECTED_PATH' | 'INVALID_PATH'; reason: string } {
  const protectedSet = new Set(
    (input.protectedPaths ?? []).map((p) => normalizeRelPath(p)).filter((p): p is string => Boolean(p)),
  )
  const manifestByPath = new Map(input.manifest.files.map((f) => [f.relativePath, f]))

  // Validate all patches before writing anything to scratch.
  const preparedPatches: {
    relativePath: string
    expectedPreimageSha256: string | null
    postimageSha256: string
    bytes: Buffer
  }[] = []

  for (const patch of input.patches) {
    const rel = normalizeRelPath(patch.relativePath)
    if (!rel) {
      return { ok: false, code: 'INVALID_PATH', reason: `Invalid patch path "${patch.relativePath}".` }
    }
    if (protectedSet.has(rel)) {
      return {
        ok: false,
        code: 'PROTECTED_PATH',
        reason: `Candidate "${input.candidateId}" attempted to modify protected path "${rel}".`,
      }
    }
    const bytes = Buffer.isBuffer(patch.content) ? Buffer.from(patch.content) : Buffer.from(patch.content, 'utf8')
    const existing = manifestByPath.get(rel)
    preparedPatches.push({
      relativePath: rel,
      expectedPreimageSha256: existing ? existing.sha256 : null,
      postimageSha256: sha256Hex(bytes),
      bytes,
    })
  }

  mkdirSync(input.scratchDir, { recursive: true, mode: 0o700 })

  // Copy immutable baseline files into isolated scratch.
  for (const entry of input.manifest.files) {
    const dest = path.join(input.scratchDir, entry.relativePath)
    mkdirSync(path.dirname(dest), { recursive: true })
    writeFileSync(dest, entry.bytes, { mode: entry.mode })
  }

  // Apply candidate patches inside scratch only.
  for (const patch of preparedPatches) {
    const dest = path.join(input.scratchDir, patch.relativePath)
    mkdirSync(path.dirname(dest), { recursive: true })
    writeFileSync(dest, patch.bytes)
  }

  return {
    ok: true,
    candidate: Object.freeze({
      candidateId: input.candidateId,
      manifestHash: input.manifest.manifestHash,
      scratchDir: input.scratchDir,
      patches: Object.freeze(preparedPatches.map((p) => Object.freeze(p))),
    }),
  }
}

/**
 * Guarded apply of a verified winning candidate:
 * 1. Verifies operator approval matches exact (candidateId, manifestHash).
 * 2. Rechecks the live manifest hash AND live target preimage hashes before writing anything.
 * 3. Writes atomically and confirms postimage hashes on disk.
 * A stale apply writes nothing.
 */
export function applyVerifiedCandidate(input: {
  manifest: InputManifest
  candidate: MaterializedCandidate
  approval: CandidateApplyApproval
}): CandidateApplyResult {
  if (
    input.approval.candidateId !== input.candidate.candidateId ||
    input.approval.manifestHash !== input.candidate.manifestHash ||
    !input.approval.evidenceId
  ) {
    return {
      ok: false,
      code: 'APPROVAL_MISMATCH',
      reason: 'Operator approval does not match the exact candidate and manifest hash.',
    }
  }

  // Re-capture live manifest to ensure no dependency or declared input changed concurrently.
  const liveManifest = captureInputManifest(
    input.manifest.projectRoot,
    input.manifest.files.map((f) => f.relativePath),
  )
  if (!liveManifest.ok || liveManifest.manifest.manifestHash !== input.manifest.manifestHash) {
    return {
      ok: false,
      code: 'STALE_MANIFEST',
      reason: 'Declared verification inputs changed on disk since staging; apply refused without writing.',
    }
  }

  // Recheck exact preimages of every target file.
  for (const patch of input.candidate.patches) {
    const livePath = path.join(input.manifest.projectRoot, patch.relativePath)
    if (patch.expectedPreimageSha256 === null) {
      try {
        lstatSync(livePath)
        return {
          ok: false,
          code: 'STALE_PREIMAGE',
          reason: `Target "${patch.relativePath}" already exists on disk; refusing overwrite.`,
        }
      } catch {
        // Expected absent.
      }
    } else {
      try {
        const liveSha = sha256Hex(readFileSync(livePath))
        if (liveSha !== patch.expectedPreimageSha256) {
          return {
            ok: false,
            code: 'STALE_PREIMAGE',
            reason: `Target "${patch.relativePath}" changed concurrently on disk; apply refused.`,
          }
        }
      } catch {
        return {
          ok: false,
          code: 'STALE_PREIMAGE',
          reason: `Target "${patch.relativePath}" is missing or unreadable on disk; apply refused.`,
        }
      }
    }
  }

  // Atomic write + postimage confirmation.
  const appliedFiles: string[] = []
  for (const patch of input.candidate.patches) {
    const livePath = path.join(input.manifest.projectRoot, patch.relativePath)
    mkdirSync(path.dirname(livePath), { recursive: true })
    const tmpPath = `${livePath}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(tmpPath, patch.bytes)
    renameSync(tmpPath, livePath)

    const confirmedSha = sha256Hex(readFileSync(livePath))
    if (confirmedSha !== patch.postimageSha256) {
      return {
        ok: false,
        code: 'POSTIMAGE_VERIFICATION_FAILED',
        reason: `Postimage hash mismatch after writing "${patch.relativePath}".`,
      }
    }
    appliedFiles.push(patch.relativePath)
  }

  return { ok: true, appliedFiles: Object.freeze(appliedFiles) }
}
