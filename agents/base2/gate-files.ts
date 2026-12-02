/**
 * Pure file-extraction helpers shared between base agents (base2) and the
 * editor agent. These walk tool-call/tool-result shapes and collect changed
 * file paths so downstream agents can reuse a durable gate pass.
 *
 * NOTE: `agents/base2/base2.ts` and `agents/editor/editor.ts` both keep
 * parallel inline copies of these helpers inside their `handleSteps`
 * generators because those functions are serialized via
 * `handleSteps.toString()` and reconstructed with `new Function(...)`.
 * Reconstructed functions lose their module closure, so they cannot
 * reference imports from this file. Keep all three implementations in
 * sync; `agents/__tests__/gate-files-parity.test.ts` asserts their parity.
 *
 * Deliberate asymmetry: the base2 inline `hasEditArtifact` copy mirrors only
 * the evidence the gate needs (kind/version, non-empty operationId,
 * recognised authorityTier, accepted outcome, matching authorityReceipt
 * operationId/receiptId, and one applied action with a string path). It does
 * NOT mirror this module's schema-level finalHashes/commit-status
 * correlation, action hash consistency, or per-index actionId correlation.
 * The base2 review gate includes receipt-backed forward effects when the
 * acknowledgement is pending. The editor's own completion check continues
 * to require a committed receipt. The inline copies are otherwise kept in
 * parity with the canonical fixtures.
 *
 * A fourth copy lives in `packages/agent-runtime/src/tools/tool-executor.ts`.
 * It cannot import from here without coupling the runtime to agent
 * internals, and it additionally matches `edit_3d_asset`. Update it in
 * lockstep whenever this list changes.
 */

import {
  fileMutationResultV1Schema,
  getConfirmedAppliedActionsV1,
} from '@codebuff/common/tools/results/filesystem'

/**
 * Returns true for tool names that mutate files on disk and therefore
 * count as a "changed file" source for the gate.
 */
export function isFileChangingTool(toolName: string): boolean {
  return (
    toolName === 'apply_patch' ||
    toolName === 'apply_smart_patch' ||
    toolName === 'edit_transaction' ||
    toolName === 'replace_range' ||
    toolName === 'rewrite_symbol' ||
    toolName === 'str_replace' ||
    toolName === 'write_file'
  )
}

/**
 * Returns true for tool-result records that prove a retained edit effect.
 *
 * Only canonical authority-backed mutation results with at least one applied
 * action count. Legacy diffs, prose, attempted inputs, and changedFiles arrays
 * are deliberately unconfirmed.
 */
export function hasEditArtifact(record: Record<string, unknown>): boolean {
  const parsed = fileMutationResultV1Schema.safeParse(record)
  return parsed.success && getConfirmedAppliedActionsV1(parsed.data).length > 0
}

/**
 * Walks a tool-call `input` payload and adds every file path it finds to
 * `out`. Handles the three edit-tool shapes used in this repo:
 *   - a top-level `path` (str_replace / replace_range / rewrite_symbol)
 *   - an `operation: { path }` wrapper or array of such wrappers (legacy
 *     apply_patch; the tool is removed but persisted histories still replay)
 *   - an `edits: [{ path }, ...]` array (edit_transaction)
 */
export function collectToolInputFiles(input: unknown, out: Set<string>): void {
  if (!input || typeof input !== 'object') return
  const record = input as Record<string, unknown>
  if (typeof record.path === 'string') out.add(record.path)
  const operation = record.operation
  const operationItems = Array.isArray(operation)
    ? operation
    : operation && typeof operation === 'object'
      ? [operation]
      : []
  for (const item of operationItems) {
    if (
      item &&
      typeof item === 'object' &&
      typeof (item as Record<string, unknown>).path === 'string'
    ) {
      out.add((item as Record<string, string>).path)
    }
  }
  const edits = record.edits
  if (Array.isArray(edits)) {
    for (const edit of edits) {
      if (
        edit &&
        typeof edit === 'object' &&
        typeof (edit as Record<string, unknown>).path === 'string'
      ) {
        out.add((edit as Record<string, string>).path)
      }
    }
  }
}

/** Collect the receipt-backed subset of a joined native spawn, not child prose. */
export function collectAgentReceiptChangedFiles(
  record: Record<string, unknown>,
  out: Set<string>,
): void {
  if (!record.agentReceipt || typeof record.agentReceipt !== 'object' || Array.isArray(record.agentReceipt)) return
  if (!Object.hasOwn(record, 'result') && !(typeof record.agentId === 'string' && typeof record.agentName === 'string' &&
      typeof record.agentType === 'string' && Object.hasOwn(record, 'value'))) return
  const receipt = record.agentReceipt as Record<string, unknown>
  if (receipt.schemaVersion !== 1 || typeof receipt.receiptId !== 'string' || !receipt.receiptId || !Array.isArray(receipt.changedFiles)) return
  for (const entry of receipt.changedFiles) {
    if (entry && typeof entry === 'object' && typeof entry.path === 'string' && entry.path.trim() &&
        typeof entry.mutationReceiptId === 'string' && entry.mutationReceiptId.trim()) out.add(entry.path)
  }
}

/** Follow native mutation or spawn results, without inspecting arbitrary payloads. */
export function visitToolValue(value: unknown, out: Set<string>): void {
  if (!value) return
  if (Array.isArray(value)) {
    for (const item of value) visitToolValue(item, out)
    return
  }
  if (typeof value !== 'object') return

  const record = value as Record<string, unknown>
  if (record.type === 'json' && 'value' in record) {
    visitToolValue(record.value, out)
    return
  }
  if (record.kind === 'file_mutation_result') {
    const parsed = fileMutationResultV1Schema.safeParse(record)
    if (!parsed.success) return
    for (const action of getConfirmedAppliedActionsV1(parsed.data)) {
      if (action.action === 'move' && action.destinationPath && action.destinationPath !== action.path) {
        out.add(action.path)
        out.add(action.destinationPath)
      } else if (action.beforeHash !== action.afterHash) out.add(action.path)
    }
    return
  }
  if (record.agentReceipt) {
    collectAgentReceiptChangedFiles(record, out)
    return
  }
  if (record.role === 'tool' && typeof record.toolName === 'string' &&
      (isFileChangingTool(record.toolName) || record.toolName === 'spawn_agents' || record.toolName === 'spawn_agent_inline')) {
    visitToolValue(record.content, out)
    return
  }
  if (record.toolResult) visitToolValue(record.toolResult, out)
  else if (record.result) visitToolValue(record.result, out)
}
