import z from 'zod/v4'

import { jsonToolResultSchema } from '../utils'
import { executionRefusalSchema } from '../execution-refusal'

import type { $ToolParams } from '../../constants'

const toolName = 'get_change_review_bundle'
const endsAgentStep = true

export const getChangeReviewBundleParams = {
  toolName,
  endsAgentStep,
  description:
    'Builds a read-only, snapshot-scoped change-review bundle from the current Git worktree, including changed files, unified diff, ownership records when available, validation evidence, and reviewer findings. It never clears findings or mutates state. The returned snapshotId is bare hex evidence-only content-keyed worktree identity (files/diff/empty-tree/HEAD — stable while no file or HEAD changes; a changed id means real worktree content drift) — not the gate attestation token. Gate/specialist/security credit uses opaque v3:… tokens from the parent gate (snapshot_id / snapshot_fingerprint), never bare bundle hex as credit identity. Empty/failed bundles must not auto-credit specialists while reviewable pending files still exist. The success payload carries snapshotIdUsage restating that the bare-hex snapshotId is evidence-only and must never be passed as params.snapshot_id or params.snapshot_fingerprint.',
  inputSchema: z.object({
    max_chars: z.number().int().min(500).max(200_000).optional(),
    include_status: z.boolean().optional().describe('Include the human-readable Git status. Defaults to true. The bundle always captures exact changed-file membership.'),
    skip_security_scan: z.boolean().optional().describe('Return Git evidence without running the optional static analyzer.'),
    review_paths: z.array(z.string().min(1).max(1000)).min(1).max(1000).optional().describe('Return a patch limited to these exact project-relative files. Requires expected_head.'),
    expected_head: z.string().regex(/^(?:unborn|[a-f0-9]{40}|[a-f0-9]{64})$/).optional().describe('Comparison HEAD supplied by the review gate.'),
    patch_offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional().describe('Byte offset for an additional scoped patch page. Use one exact file path when paging.'),
  }),
  outputSchema: jsonToolResultSchema(
    z.union([
      z.object({
        snapshotId: z.string(),
        repositoryId: z.string(),
        workspaceId: z.string(),
        workspaceRevision: z.number().int().nonnegative().optional(),
        workspaceSnapshotId: z.string().optional(),
        headCommit: z.string(),
        status: z.string().optional(),
        files: z.array(z.string()),
        diff: z.string(),
        diffBasis: z.enum(['worktree-vs-head', 'last-commit', 'none']).optional(),
        untrackedFiles: z.array(z.string()).optional(),
        truncated: z.boolean(),
        patchOffset: z.number().int().nonnegative().optional(),
        nextPatchOffset: z.number().int().positive().optional(),
        ownership: z.array(z.record(z.string(), z.any())),
        validation: z.array(z.record(z.string(), z.any())),
        findings: z.array(z.record(z.string(), z.any())),
        // P3-T11 (LI-10): additive Semgrep --baseline-commit layer. Optional
        // so existing consumers parse unchanged; a soft status, never an
        // error, when the sidecar is absent/slow/failing.
        securityScan: z
          .object({
            status: z.enum(['ok', 'unavailable', 'error', 'skipped']),
            findings: z.array(z.record(z.string(), z.any())),
            reason: z.string().optional(),
            toolVersion: z.string().optional(),
            // Additive: set when the scan's file cap (MAX_SEMGREP_FILES)
            // truncated the scanned file list; optional so existing
            // consumers parse unchanged.
            truncated: z.boolean().optional(),
          })
          .optional(),
        // Additive: restates in the payload itself that the bare-hex
        // snapshotId is evidence-only and must never be passed as
        // params.snapshot_id or params.snapshot_fingerprint. Optional so
        // existing consumers parse unchanged.
        snapshotIdUsage: z.string().optional(),
      }),
      z.object({ errorMessage: z.string(), executionRefusal: executionRefusalSchema.optional() }),
    ]),
  ),
} satisfies $ToolParams
