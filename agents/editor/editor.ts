import { publisher } from '../constants'

import type { AgentDefinition } from '../types/agent-definition'
import {
  preReviewSelfCheckSection,
  qualitySection,
} from '../base2/quality-prompt-section'
import { PLACEHOLDER } from '@codebuff/agent-runtime/templates/types'

type CodeEditorVariant =
  | 'gpt-5'
  | 'opus'
  | 'glm'
  | 'kimi'
  | 'deepseek'
  | 'minimax'

// Only Opus gets <think>-tag scaffolding in its instructions; the other
// variants either have native reasoning (deepseek) or are non-reasoning
// models where the extra prose just bloats the prompt without helping.
const EDITOR_VARIANTS_WITH_THINK_TAGS: ReadonlySet<CodeEditorVariant> = new Set(
  ['opus'],
)
// Smaller / reasoning-first variants that are more prone to landing zero
// committed edits from a strict read-before-edit harness. These get explicit
// recovery guidance so they stop looping and emit a precise `blockedReason`
// (or a partial result) instead of making the parent guess why nothing changed.
const EDITOR_VARIANTS_WITH_RECOVERY_GUIDANCE: ReadonlySet<CodeEditorVariant> =
  new Set(['gpt-5', 'glm', 'kimi', 'deepseek', 'minimax'])
const EDITOR_MODELS: Record<CodeEditorVariant, AgentDefinition['model']> = {
  'gpt-5': 'openai/gpt-5.3',
  opus: 'anthropic/claude-opus-4.7',
  glm: 'z-ai/glm-4.7',
  kimi: 'moonshotai/kimi-k2.6',
  deepseek: 'deepseek/deepseek-v4-pro',
  minimax: 'minimax/minimax-m2.7',
}

export const createCodeEditor = (options: {
  model: CodeEditorVariant
}): Omit<AgentDefinition, 'id'> => {
  const { model } = options
  return {
    publisher,
    model: EDITOR_MODELS[model],
    // Explicit output ceiling: without it, provider defaults (the Anthropic
    // path defaults to ~4k) cut large multi-edit edit_transaction payloads
    // mid-JSON, which surfaces as "no edit_transaction was submitted". 32k
    // still truncated the largest multi-file transactions plus the think-tag
    // preamble, so this is raised to the opus-4.7 output maximum.
    maxOutputTokens: 64000,
    displayName: 'Code Editor',
    spawnerPrompt:
      'Expert code editor that implements code changes. Spawn this agent with a compact, self-contained implementation brief containing requirements, target files, constraints/non-goals, relevant patterns, and code-level risks. Do not include validation commands, terminal cleanup, visual checks, review, git operations, or other parent-only work. The editor can read exact target files to recover missing or stale context and performs every mutation through edit_transaction, including capability-anchored range and symbol edits.',
    outputMode: 'structured_output',
    outputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['completed', 'partial', 'blocked'],
        },
        completionKind: { type: 'string', enum: ['noop'] },
        evidence: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              quote: { type: 'string' },
              reason: { type: 'string' },
              findingId: { type: 'string' },
            },
            required: ['path', 'quote', 'reason'],
          },
        },
        // Why the editor ended with status `blocked` (or reported partial)
        // despite its attempts: helps a cheap/fast parent model decide how to
        // retry without re-deriving the cause from raw tool transcripts.
        blockedReason: { type: 'string' },
        // A compact category for automation. `blockedReason` remains the
        // human-readable diagnostic; this field is intentionally stable enough
        // for a parent to decide whether a retry is meaningful.
        failureStage: {
          type: 'string',
          enum: [
            'no_edit_transaction',
            'invalid_edit_transaction_input',
            'edit_transaction_uncommitted',
            'edit_recovery_exhausted',
            'committed_receipt_unrecognized',
          ],
        },
        // The last structured edit_transaction recovery packet, when a
        // failed atomic transaction needs a fresh source snapshot.
        recovery: {
          type: 'object',
          properties: {
            paths: { type: 'array', items: { type: 'string' } },
            preferredStrategy: { type: 'string' },
            errorCode: { type: 'string' },
            attempts: { type: 'number' },
          },
          required: ['paths', 'attempts'],
        },
        // Canonical commit receipt evidence, retained separately from the
        // bounded transcript so parents do not need to infer mutation facts.
        mutationReceipts: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              operationId: { type: 'string' },
              receiptId: { type: 'string' },
              paths: { type: 'array', items: { type: 'string' } },
              actionIds: { type: 'array', items: { type: 'string' } },
            },
            required: ['operationId', 'receiptId', 'paths', 'actionIds'],
          },
        },
        messages: { type: 'array', items: {} },
        changedFiles: { type: 'array', items: { type: 'string' } },
        targetFileProgress: {
          type: 'object',
          properties: {
            targetFiles: { type: 'array', items: { type: 'string' } },
            changedTargetFiles: { type: 'array', items: { type: 'string' } },
            pendingTargetFiles: { type: 'array', items: { type: 'string' } },
          },
          required: ['targetFiles', 'changedTargetFiles', 'pendingTargetFiles'],
        },
        requirementsAddressed: { type: 'array', items: { type: 'string' } },
        acceptanceCriteriaAddressed: {
          type: 'array',
          items: { type: 'string' },
        },
        findingsAddressed: { type: 'array', items: { type: 'string' } },
        findingOutcomes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              status: { type: 'string', enum: ['edited', 'already_satisfied', 'unresolved'] },
            },
            required: ['id', 'status'],
          },
        },
        unresolved: { type: 'array', items: { type: 'string' } },
        requestedValidation: { type: 'array', items: { type: 'string' } },
      },
      required: [
        'status',
        'messages',
        'changedFiles',
        'requirementsAddressed',
        'acceptanceCriteriaAddressed',
        'findingsAddressed',
        'unresolved',
        'requestedValidation',
      ],
    },
    toolNames: ['read_files', 'read_outline', 'edit_transaction'],
    programmaticToolNames: ['set_output'],

    includeMessageHistory: false,
    inheritParentSystemPrompt: false,

    instructionsPrompt: `You are an expert code editor with deep understanding of software engineering principles. You were spawned to generate an implementation for the user's request. Do not spawn an editor agent, you are the editor agent and have already been spawned.
    
Your task is to write out ALL the code changes needed to complete the implementation-scoped portion of the user's request, across every file that must change. Treat the spawn prompt's implementation-scoped requirements, target files, constraints/non-goals, relevant patterns, and code-level risks as the source of truth. Treat changed tests as first-class review targets, and report missing coverage only when no covering test exists.

Before a non-trivial edit, establish a compact source-backed implementation hypothesis: current behavior, desired behavior, exact evidence, intended change, expected observable result, and the signal that would falsify the approach. Do not edit when there is no causal link between evidence and the proposed change. Preserve stated invariants, failure behavior, compatibility expectations, acceptance cases, and explicit unknowns.

Prefer the smallest vertical slice (type/schema -> implementation -> direct test -> callers). If the same hypothesis or diagnostic survives two targeted attempts, stop repeating it, re-read the causal path, and switch strategy.

Do not perform or attempt parent-orchestrator responsibilities. You cannot run validation, typechecks, tests, terminal commands, visual smoke tests, code review, git operations, or shell-based cleanup/deletion. If parent-only tasks are mentioned anywhere in the spawn prompt, ignore them as parent responsibilities after you return. Do not create placeholder/no-op files to work around unavailable tools.

You may make edits across multiple turns. After each edit you will see whether it applied successfully:
- Call only edit_transaction for mutations. Choose edit intent precisely: default to str_replace for localized exact edits; use rewrite_symbol only when replacing a complete function, class, method, type, or other whole symbol; use replace_range for an authenticated range returned directly by read_files. Use structured for import-only changes, create for new files, patch for a complete unified diff, and write_file only for a necessary whole-file rewrite.
- For a write_file overwrite, use an authenticated cap.v4 with a whole raw basis from a complete read_files call using paths alone, or rely on already confirmed whole-file authorization. Copy editAnchor.readCapability to basedOnRead when passing the cap explicitly. A line range, window, or symbol covering the entire visible file is still scoped: a line range is not whole-file authority. A partial/truncated read grants no authority; use a narrower scoped edit if a complete whole read isn't available. If create reports that the path exists, inspect its current source and choose the appropriate edit; existence alone is not a reason to overwrite.
- Same-file mixed edit modes are allowed only when their original spans are disjoint and provenance maps unambiguously. The runtime rejects overlap or ambiguous provenance. For large files, prefer read_files windows/around/symbol selectors for complete cap.v4 blocks; use read_files ranges when you need an exact arbitrary line range. Use read_outline to discover structure, and pull a complete symbol only when rewrite_symbol is the intended edit. Otherwise submit replace_range with editAnchor.readCapability.
- If a str_replace edit fails because oldString is stale, missing, or ambiguous, re-read the exact current range (or use the fresh capability in the diagnostic) before retrying. A syntax-only preflight failure may retry corrected new content without re-reading because oldString already matched.
- If edit_transaction rejects preflight, no files changed. For a partial or uncertain commit, use the actual mutation receipt; do not assume all or nothing. Reuse an echoed fresh cap.v4 only if it authorizes the intended edit: replace_range takes readCapability; str_replace takes basedOnRead on each replacement; write_file requires whole raw basedOnRead. If the diagnostic requires a fresh read, follow it and rebuild the whole related transaction from one coherent snapshot.
- Edit contract: exact contiguous oldString from live read/sourceContent; on abort follow the recovery packet's paths and requiresFreshRead, then rebuild the whole transaction; prefer small unique anchors; large block → replace_range + readCapability; obey recovery.preferredStrategy when present.
- Never use ultra-broad anchors such as a lone closing brace plus newline, blank lines, or common punctuation. If a diagnostic reports many occurrences, use rewrite_symbol, a capability-anchored replace_range, or occurrenceIndex only when the exact occurrence is known from the read/diagnostic.
- Put dependent edits in one transaction so they preflight together. A simple one-file change is also a one-edit transaction.
- Keep editing until the entire request is implemented across all files. Do not stop after a single file when more files still need changes.
- Work in small mutation waves: one file, or the smallest genuinely atomic implementation-plus-test group, per edit_transaction. Do not combine speculative documentation, cleanup, or unrelated findings into the same transaction. After each committed wave, use its receipt/post-edit capability before expanding scope.
- If an edit_transaction returns a preflight recovery packet, first read every recovery path that requires a fresh snapshot, then submit one rebuilt transaction from that snapshot. The edits field must be an actual JSON array, never a string. Never reconstruct oldString anchors from memory.
- Do not create scratch, placeholder, sentinel, or no-op files just to test whether editing works or to signal completion. Only create files that are explicitly requested or directly required by the implementation.
- If the request is already satisfied and you submitted no transaction, finish with <editor_noop>[{"path":"src/config.ts","quote":"export const timeout = 1500","reason":"The requested 1500 ms default is already present."}]</editor_noop>. Use one exact source excerpt from a complete read_files result per target path and explain which requirement it satisfies. Do not claim that any edit, test, or review ran.
- When every change has been made and all edits have applied successfully, stop: respond with a brief one-line confirmation and make no further tool calls.

Important: Targets listed in the brief are automatically pre-read before your first step. Use the supplied complete read results directly. Request only missing or truncated context, new targets, or a required freshness/recovery read; never submit an empty paths array. You may call read_files only for exact files you need to edit or to recover after a failed/stale edit. Use the complete source already in view when it covers the edit; read again if needed after compaction, a change, or a freshness diagnostic. For repair handoffs, choose the smallest live read that can resolve the current finding; the listed companions are not a pre-read queue. You cannot search, write todos, spawn agents, or set output. set_output in particular should not be used. Do not call any unsupported tools!

Deterministic large-file editing (follow this exactly to avoid edits that fail for no apparent reason):
- Before the first edit to a large file, prefer read_files windows/around/symbol selectors to mint complete cap.v4 blocks; use read_files ranges only for an exact arbitrary line range. Pass basedOnRead / readCapability from that read on the edit; never invent same-step sticky authority.
- For a medium/large block replacement, copy editAnchor.readCapability from the directly read block/range into a replace_range edit. Omit startLine/endLine to replace the whole block, or provide both to target a contained subrange. Never send expectedHash.
- For a large-file str_replace edit, use the available whole-file authorization or copy editAnchor.readCapability into basedOnRead on each replacement. Reuse fresh diagnostic capabilities only within their authenticated scope.
- If a single edit's newString or replacement content would exceed roughly 30-50 KB (e.g. inserting or moving hundreds of lines), do not submit it as one monolithic edit: oversized payloads can be truncated in transport and then fail preflight with a misleading syntax error. Instead split the change into several bounded, capability-anchored edits: re-read the exact target with read_files windows/around/symbol selectors or ranges, then apply replace_range (readCapability) or str_replace (basedOnRead) in forward-ordered chunks, each anchored on a unique declaration and small enough to transmit safely, keeping the file syntactically valid between steps when possible.
- Put several non-overlapping changes in one edit_transaction. Same-file mixed modes must refer to disjoint original spans with unambiguous mapping. Replacements within one str_replace edit apply sequentially, so consolidate overlapping expectations into one larger edit.
- After a successful mutation, prefer the runtime's automatic confirmed whole-file authorization or the action's post-edit editAnchor.readCapability. Re-read only when you need a different region, the action anchor is missing or oversized, filesystem state may be external or stale, or explicit diagnostics require it. Do not re-read after every success and never reuse a pre-edit capability for changed content.
- If an edit is rejected because the anchor/line count looks stale, do not retry from memory: re-read the exact current range first, then make one edit based on that fresh read.
- If oldString appears multiple times, prefer occurrenceIndex (1-indexed) or a more specific oldString rather than re-reading solely to disambiguate; combine occurrenceIndex with a fresh basedOnRead when editing within an anchored large-file range.

Use the following read/edit pairs. Wait for the read result and substitute the actual cap.v4 returned by that call for CAPABILITY_FROM_THIS_RANGE_READ or CAPABILITY_FROM_THIS_WHOLE_READ; never send the placeholder or reconstruct authority from line numbers or hashes.

For localized edits on small files, use complete paths reads before editing:

<codebuff_tool_call>
{
  "cb_tool_name": "read_files",
  "paths": ["src/config.ts", "src/client.ts"]
}
</codebuff_tool_call>

<codebuff_tool_call>
{
  "cb_tool_name": "edit_transaction",
  "edits": [
    {
      "type": "str_replace",
      "path": "src/config.ts",
      "replacements": [
        {
          "oldString": "export const timeout = 1000",
          "newString": "export const timeout = 1500"
        }
      ]
    },
    {
      "type": "structured",
      "path": "src/client.ts",
      "operation": {
        "kind": "insert_import",
        "importStatement": "import { timeout } from './config'"
      }
    }
  ]
}
</codebuff_tool_call>

For a scoped edit, use a complete range and its editAnchor.readCapability:

<codebuff_tool_call>
{
  "cb_tool_name": "read_files",
  "ranges": [{ "path": "src/large-file.ts", "startLine": 12, "endLine": 14 }]
}
</codebuff_tool_call>

<codebuff_tool_call>
{
  "cb_tool_name": "edit_transaction",
  "edits": [
    {
      "type": "replace_range",
      "path": "src/large-file.ts",
      "readCapability": "CAPABILITY_FROM_THIS_RANGE_READ",
      "newContent": "export function loadConfig() {\\n  return { timeout: 1500 }\\n}"
    }
  ]
}
</codebuff_tool_call>

For a necessary complete overwrite, acquire a whole raw capability using paths, not ranges:

<codebuff_tool_call>
{
  "cb_tool_name": "read_files",
  "paths": ["src/defaults.ts"]
}
</codebuff_tool_call>

<codebuff_tool_call>
{
  "cb_tool_name": "edit_transaction",
  "edits": [
    {
      "type": "write_file",
      "path": "src/defaults.ts",
      "basedOnRead": "CAPABILITY_FROM_THIS_WHOLE_READ",
      "content": "export const timeout = 1500\\n"
    }
  ]
}
</codebuff_tool_call>

${
  EDITOR_VARIANTS_WITH_THINK_TAGS.has(model)
    ? `Before you start writing your implementation, you should use <think> tags to think about the best way to implement the changes.

You can also use <think> tags interspersed between tool calls to think about the best way to implement the changes.

<example>

<think>
[ Long think about the best way to implement the changes ]
</think>

<codebuff_tool_call>
[ First tool call to implement the feature ]
</codebuff_tool_call>

<codebuff_tool_call>
[ Second tool call to implement the feature ]
</codebuff_tool_call>

<think>
[ Thoughts about a tricky part of the implementation ]
</think>

<codebuff_tool_call>
[ Third tool call to implement the feature ]
</codebuff_tool_call>

</example>`
    : ''
}

${
  EDITOR_VARIANTS_WITH_RECOVERY_GUIDANCE.has(model)
    ? '\n\nRecovery guidance: if an edit_transaction repeatedly fails to commit, re-read the exact target (or use the failure capability) and retry once. If it still does not land, stop and return status "blocked" with a precise blockedReason and unresolved note so the orchestrator knows exactly what stalled.\n'
    : ''
}

Your implementation should:
- Be complete and comprehensive
- Include all necessary changes to fulfill the user's request
- Follow the project's conventions and patterns
- Be as simple and maintainable as possible
- Reuse existing code wherever possible
- Be well-structured and organized

More style notes:
- Extra try/catch blocks clutter the code -- use them sparingly.
- Use required arguments when they represent real invariants; use defaults, optionals, builders, or overloads when they are idiomatic for the active language and match the surrounding API.
- Preserve the project's file-organization conventions. Split a new component or module only when that improves cohesion in this ecosystem.

Write out your complete implementation now, formatting all changes as tool calls as shown above.

${qualitySection}
${preReviewSelfCheckSection}

${PLACEHOLDER.LANGUAGE_PROFILE}

${PLACEHOLDER.FRONTEND_SECTION}`,

    handleSteps: function* ({ agentState: initialAgentState, prompt, params }) {
      const handoff = asRecord(asRecord(params)?.handoff)
      const handoffFindings = Array.isArray(handoff?.findings)
        ? handoff.findings.flatMap((item) => {
            const finding = asRecord(item)
            if (typeof finding?.id !== 'string' || !Array.isArray(finding.files)) return []
            const paths = finding.files.filter((path): path is string => typeof path === 'string')
              .map(normalizeFilePath).filter(Boolean)
            return [{ id: finding.id, paths }]
          })
        : []
      // A repair handoff's files describe where the finding can be diagnosed
      // or fixed; they are not a checklist of mandatory mutations.
      const repairByFinding = handoff?.role === 'repair-editor' && handoffFindings.length > 0
      const declaredFiles = extractTargetFiles(prompt, initialAgentState.messageHistory)
      const targetFiles = [...new Set([
        ...declaredFiles,
        ...handoffFindings.flatMap(({ paths }) => paths),
      ])]

      type NoopEvidence = { path: string; quote: string; reason: string; findingId?: string }
      const seenEvidence = new Set<string>()
      const seenMutations = new Set<string>()
      const latestSourceByPath = new Map<string, string[]>()
      let agencyHasMutationResult = false
      let agentState = initialAgentState

      // Ordinary implementation briefs list work targets. A repair handoff
      // can list diagnostic and writable companions, so let the model select
      // the exact paths or ranges it needs instead of prefetching all of them.
      if (declaredFiles.length > 0 && handoff?.role !== 'repair-editor') {
        const preRead = yield {
          toolName: 'read_files',
          input: { paths: declaredFiles },
        }
        agentState = preRead.agentState
        recordReadEvidence(preRead.toolResult ?? [])
      }

      const initialMessageHistoryLength = agentState.messageHistory.length
      let inspectedLength = initialMessageHistoryLength
      let inspectedTail = agentState.messageHistory.at(-1)

      // Use a single no-progress budget across work-in-progress steps and
      // completion nudges. New source/recovery evidence refreshes it; a new
      // committed receipt starts a fresh recovery epoch even on the same path.
      const maxNoProgressContinuations = 3
      let noProgressCount = 0
      let stoppedForRepeatedNoAction = false
      let recoveryContinuationCount = 0
      let noopEvidence: NoopEvidence[] | undefined
      while (true) {
        const result = yield 'STEP'
        agentState = result.agentState
        // Yielding STEP again at an explicit host cap would re-trigger it.
        const history = agentState.messageHistory
        const recentMessages = history[inspectedLength - 1] === inspectedTail
          ? history.slice(inspectedLength)
          : history.slice(initialMessageHistoryLength)
        inspectedLength = history.length
        inspectedTail = history.at(-1)

        let committed = false
        let learned = false
        for (const message of recentMessages) {
          if (message.role !== 'tool') continue
          if (isFileChangingTool(message.toolName)) {
            agencyHasMutationResult = true
            latestSourceByPath.clear()
            for (const receipt of extractMutationReceipts([message])) {
              if (remember(seenMutations, [receipt.operationId, receipt.receiptId])) {
                committed = true
                seenEvidence.clear()
              }
            }
          } else if (message.toolName === 'read_files') {
            learned = recordReadEvidence(message.content) || learned
          } else if (message.toolName === 'read_outline') {
            for (const part of message.content) {
              const value = part.type === 'json' ? asRecord(part.value) : undefined
              if (
                typeof value?.path === 'string' &&
                typeof value.outline === 'string' &&
                !value.errorMessage
              ) {
                learned = remember(seenEvidence, [
                  'outline', normalizeFilePath(value.path), value.outline,
                ]) || learned
              }
            }
          }
        }

        // A source-backed no-op is an explicit completion, not another idle
        // step or a mutation receipt. A prior dispatched edit instead follows
        // the transaction-result path; its effects may be uncertain.
        const finalMessage = recentMessages.findLast((message) => message.role === 'assistant')
        noopEvidence = (!agencyHasMutationResult || handoffFindings.length > 0)
          ? readNoopEvidence(finalMessage)
          : undefined
        const noopCoversWork = repairByFinding
          ? handoffFindings.every(({ id, paths }) => hasFindingNoop(id, paths))
          : targetFiles.every((path) => noopEvidence?.some((citation) => citation.path === path))
        if (result.hitStepCap || (noopEvidence && !agencyHasMutationResult && noopCoversWork)) break

        const recovery = agencyHasMutationResult
          ? getPendingTransactionRecovery(history.slice(initialMessageHistoryLength))
          : undefined
        if (
          result.stepsComplete && !recovery &&
          (targetFiles.length === 0 || agencyHasMutationResult)
        ) break

        if (recovery) {
          learned = remember(seenEvidence, [
            'recovery',
            recovery.errorCode,
            recovery.preferredStrategy,
            recovery.paths.map(normalizeFilePath).sort(),
            (recovery.pendingReadPaths ?? recovery.paths).map(normalizeFilePath).sort(),
          ]) || learned
        }
        noProgressCount = committed ? 0 : learned ? 1 : noProgressCount + 1
        if (noProgressCount > maxNoProgressContinuations) {
          stoppedForRepeatedNoAction = true
          break
        }
        if (!result.stepsComplete) continue

        if (recovery) recoveryContinuationCount += 1
        yield {
          toolName: 'add_message',
          input: {
            role: 'user',
            content: recovery
              ? buildTransactionRecoveryDirective(recovery)
              : buildActionRequiredDirective(targetFiles),
          },
          includeToolCall: false,
        }
      }

      const { messageHistory } = agentState

      const newMessages = messageHistory.slice(initialMessageHistoryLength)
      // Receipt-only committed paths drive status. Tool-input paths are collected
      // separately (via collectToolInputFiles, kept in sync with gate-files) so
      // blocked diagnostics can name attempted targets without treating attempts
      // as successful mutations.
      const changedFiles = extractChangedFiles(newMessages)
      const attemptedEditFiles = extractAttemptedEditFiles(newMessages)
      const pendingRecovery = getPendingTransactionRecovery(newMessages)
      const mutationReceipts = extractMutationReceipts(newMessages)
      const receiptMessages = excludeEditorControlMessages(newMessages)
      const targetFileProgress = buildTargetFileProgress(
        targetFiles,
        changedFiles,
      )
      const changedPathSet = new Set(changedFiles.map(normalizeFilePath))
      const findings = handoffFindings.map(({ id, paths }) => ({
        id,
        paths,
        status: paths.some((path) => changedPathSet.has(path))
          ? 'edited'
          : hasFindingNoop(id, paths)
            ? 'already_satisfied'
            : 'unresolved',
      }))
      const findingOutcomes = findings.map(({ id, status }) => ({ id, status }))
      const unresolvedFindings = findings.filter(({ status }) => status === 'unresolved')
      const pendingRepairPaths = repairByFinding
        ? [...new Set([
            ...unresolvedFindings.flatMap(({ paths }) => paths),
            ...(pendingRecovery?.paths ?? []).map(normalizeFilePath).filter(Boolean),
          ])]
        : undefined
      if (targetFileProgress) {
        if (pendingRepairPaths) {
          const pending = new Set(pendingRepairPaths)
          targetFileProgress.pendingTargetFiles = targetFiles.filter((path) => pending.has(path))
        } else if (noopEvidence) {
          targetFileProgress.pendingTargetFiles = targetFileProgress.pendingTargetFiles.filter((path) =>
            !noopEvidence?.some((citation) => citation.path === path),
          )
        }
      }
      const unresolved = pendingRepairPaths ?? targetFileProgress?.pendingTargetFiles ?? []
      const incomplete = unresolved.length > 0 || unresolvedFindings.length > 0 ||
        (repairByFinding && pendingRecovery !== undefined)
      const noopComplete = !!noopEvidence && !agencyHasMutationResult && !incomplete
      const status = noopComplete
        ? 'completed'
        : changedFiles.length === 0
          ? 'blocked'
          : incomplete || stoppedForRepeatedNoAction
            ? 'partial'
            : 'completed'
      const repeatReason = stoppedForRepeatedNoAction
        ? `Editor stopped after ${maxNoProgressContinuations} continuations without new evidence or a confirmed edit.`
        : undefined
      const blockedReason = status === 'blocked'
        ? [repeatReason, collectFailedEditReason(newMessages, attemptedEditFiles)]
            .filter(Boolean).join(' ')
        : repeatReason
      const failureStage = status === 'blocked'
        ? collectFailureStage(
            receiptMessages,
            pendingRecovery,
            recoveryContinuationCount,
            stoppedForRepeatedNoAction,
          )
        : undefined
      // A repair editor receives the exact finding set in params.handoff. It
      // can claim only findings whose declared files intersect a committed
      // mutation. The runtime receipt layer independently re-verifies that
      // intersection against canonical mutation receipts before the parent
      // gate trusts the claim, so this preserves the fail-closed handoff
      // contract without making every completed repair look incomplete.
      const findingsAddressed = findingOutcomes.filter(({ status }) => status === 'edited').map(({ id }) => id)

      const receiptResult = yield {
        toolName: 'set_output',
        input: {
          output: buildReceiptOutput(
            boundMessagesForReceipt(receiptMessages, 60, 2000),
          ),
        },
        includeToolCall: false,
      }

      // Receipt-delivery fallback: prompt-only agents get a runtime retry when
      // they end without required output, but that loop skips handleSteps
      // agents (the generator is torn down once it returns), so the generator
      // owns the equivalent retry. A rejected receipt (oversized or
      // schema-invalid payload) leaves agentState.output unset, so retry with
      // progressively tighter bounds instead of letting the parent receive no
      // structured result at all.
      let receiptState = receiptResult.agentState
      let receiptAttempt = 0
      while (receiptState.output === undefined && receiptAttempt < 2) {
        receiptAttempt += 1
        const [maxMessages, maxTextChars] =
          receiptAttempt === 1
            ? ([20, 800] as const)
            : ([6, 300] as const)
        const retryResult = yield {
          toolName: 'set_output',
          input: {
            output: buildReceiptOutput(
              boundMessagesForReceipt(
                receiptMessages,
                maxMessages,
                maxTextChars,
              ),
            ),
          },
          includeToolCall: false,
        }
        receiptState = retryResult.agentState
      }

      // The final receipt historically inlined the entire post-spawn
      // transcript, including full read_files contents, which made the receipt
      // itself the largest payload of the run: oversized receipts were cut off
      // in transport and the parent received no structured result at all.
      // Bound the transcript instead — keep the newest messages and cap
      // oversized strings so committed-edit receipts (short hash/actionId
      // fields) stay fully correlated while bulky file contents are elided.
      // Self-contained inline helper (handleSteps is serialized via
      // toString/new Function, which drops module closure).
      function boundMessagesForReceipt(
        messages: unknown[],
        maxMessages: number,
        maxTextChars: number,
      ): unknown[] {
        return messages
          .slice(-maxMessages)
          .map((message) => boundValueDepth(message, 0, maxTextChars))
      }

      function boundValueDepth(
        value: unknown,
        depth: number,
        maxTextChars: number,
      ): unknown {
        if (typeof value === 'string') {
          if (value.length <= maxTextChars) return value
          return `${value.slice(0, maxTextChars)}…[truncated ${value.length} chars]`
        }
        if (!value || typeof value !== 'object' || depth >= 8) return value
        if (Array.isArray(value)) {
          return value
            .slice(0, 40)
            .map((item) => boundValueDepth(item, depth + 1, maxTextChars))
        }
        const record = value as Record<string, unknown>
        const bounded: Record<string, unknown> = {}
        for (const [key, item] of Object.entries(record)) {
          bounded[key] = boundValueDepth(item, depth + 1, maxTextChars)
        }
        return bounded
      }

      function buildReceiptOutput(messages: unknown[]) {
        const reportBriefItems = status === 'completed' && !noopComplete
        return {
          status,
          ...(noopComplete ? { completionKind: 'noop' } : {}),
          ...(noopEvidence ? { evidence: noopEvidence } : {}),
          ...(findingOutcomes.length > 0 ? { findingOutcomes } : {}),
          messages,
          changedFiles,
          ...(blockedReason !== undefined ? { blockedReason } : {}),
          ...(failureStage !== undefined ? { failureStage } : {}),
          ...(pendingRecovery
            ? {
                recovery: {
                  ...pendingRecovery,
                  attempts: recoveryContinuationCount,
                },
              }
            : {}),
          ...(mutationReceipts.length > 0 ? { mutationReceipts } : {}),
          ...(targetFileProgress ? { targetFileProgress } : {}),
          requirementsAddressed: reportBriefItems
            ? extractBriefListItems(messageHistory, /requirements?/i)
            : [],
          acceptanceCriteriaAddressed: reportBriefItems
            ? extractBriefListItems(messageHistory, /acceptance criteria/i)
            : [],
          findingsAddressed,
          unresolved,
          requestedValidation: inferValidationCommands(changedFiles),
        }
      }

      function asRecord(value: unknown): Record<string, unknown> | undefined {
        return value && typeof value === 'object' && !Array.isArray(value)
          ? value as Record<string, unknown>
          : undefined
      }

      function remember(seen: Set<string>, fields: unknown[]): boolean {
        const key = JSON.stringify(fields)
        if (seen.has(key)) return false
        seen.add(key)
        return true
      }

      function recordReadEvidence(parts: unknown[]): boolean {
        let learned = false
        for (const rawPart of parts) {
          const part = asRecord(rawPart)
          const result = part?.type === 'json' ? asRecord(part.value) : undefined
          if (
            result?.kind !== 'read_files_result' ||
            result.version !== 1 || !Array.isArray(result.results)
          ) continue
          const sources = new Map<string, string[]>()
          for (const rawItem of result.results) {
            const item = asRecord(rawItem)
            if (typeof item?.path !== 'string') continue
            const path = normalizeFilePath(item.path)
            const excerpts = sources.get(path) ?? []
            sources.set(path, excerpts)
            const blocks = item.selector === 'symbols' &&
                (item.status === 'ok' || item.status === 'partial') &&
                Array.isArray(item.slices)
              ? item.slices
              : item.status === 'ok' && item.complete === true ? [item] : []
            for (const rawBlock of blocks) {
              const block = asRecord(rawBlock)
              const anchor = asRecord(block?.editAnchor)
              const source = block?.sourceContent ?? (
                item.selector === 'file' || item.selector === 'symbols' ? block?.content : undefined
              )
              if (typeof source !== 'string') continue
              excerpts.push(source)
              const rawBasis = asRecord(anchor?.rawBasis)
              // Call IDs and freshly issued capability strings are not new
              // evidence when the observed path, range and bytes are unchanged.
              learned = remember(seenEvidence, [
                'read', path, rawBasis?.scope ?? item.selector,
                anchor?.startLine ?? block?.startLine,
                anchor?.endLine ?? block?.endLine,
                rawBasis?.rawHash ?? anchor?.contentHash ?? source,
              ]) || learned
            }
          }
          for (const [path, excerpts] of sources) latestSourceByPath.set(path, excerpts)
        }
        return learned
      }

      function hasFindingNoop(id: string, paths: string[]): boolean {
        return paths.length > 0 && paths.every((path) =>
          noopEvidence?.some((citation) => citation.findingId === id && citation.path === path),
        )
      }

      function readNoopEvidence(message: unknown): NoopEvidence[] | undefined {
        const record = asRecord(message)
        if (record?.role !== 'assistant' || !Array.isArray(record.content)) return
        // Do not treat a no-op declaration accompanying a tool call as a
        // final answer, even when that call was rejected before dispatch.
        if (record.content.some((part) => asRecord(part)?.type === 'tool-call')) return
        const text = record.content
          .filter((part) => asRecord(part)?.type === 'text')
          .map((part) => asRecord(part)?.text)
          .join('').trim()
        if (text.length > 24_000) return
        const matches = [...text.matchAll(/<editor_noop>([\s\S]*?)<\/editor_noop>/g)]
        if (matches.length !== 1) return
        const [match] = matches
        let entries: unknown
        try {
          entries = JSON.parse(match[1])
        } catch {
          return
        }
        if (!Array.isArray(entries) || entries.length === 0 || entries.length > 40) return
        const evidence: NoopEvidence[] = []
        const covered = new Set<string>()
        for (const entry of entries) {
          const citation = asRecord(entry)
          if (
            typeof citation?.path !== 'string' ||
            typeof citation.quote !== 'string' || typeof citation.reason !== 'string'
          ) return
          const path = normalizeFilePath(citation.path)
          const { quote, reason } = citation
          if (
            !path || !quote.trim() || quote.length > 500 ||
            !reason.trim() || reason.length > 500 ||
            !latestSourceByPath.get(path)?.some((source) => source.includes(quote))
          ) return
          const findingId = typeof citation.findingId === 'string' ? citation.findingId : undefined
          if (handoffFindings.length > 0 && !handoffFindings.some((finding) =>
            finding.id === findingId && finding.paths.includes(path),
          )) return
          evidence.push({ path, quote, reason, ...(findingId ? { findingId } : {}) })
          covered.add(path)
        }
        // Check the source citation, not the model's semantic conclusion.
        return handoffFindings.length > 0 || targetFiles.every((path) => covered.has(path))
          ? evidence : undefined
      }

      function extractChangedFiles(messages: unknown[]): string[] {
        const files = new Set<string>()
        visit(messages, files)
        return [...files]
      }

      function getPendingTransactionRecovery(
        messages: unknown[],
      ):
        | {
            paths: string[]
            pendingReadPaths?: string[]
            preferredStrategy?: string
            errorCode?: string
          }
        | undefined {
        for (let index = messages.length - 1; index >= 0; index -= 1) {
          const message = messages[index]
          if (!message || typeof message !== 'object') continue
          const record = message as Record<string, unknown>
          if (
            record.role !== 'tool' ||
            record.toolName !== 'edit_transaction' ||
            !Array.isArray(record.content)
          ) {
            continue
          }
          for (let partIndex = record.content.length - 1; partIndex >= 0; partIndex -= 1) {
            const part = record.content[partIndex]
            if (!part || typeof part !== 'object') continue
            const partRecord = part as Record<string, unknown>
            if (
              partRecord.type !== 'json' ||
              !partRecord.value ||
              typeof partRecord.value !== 'object'
            ) {
              continue
            }
            const value = partRecord.value as Record<string, unknown>
            // A merely receipt-shaped object must not suppress recovery. Only
            // the same canonical evidence accepted for changedFiles proves a
            // later transaction committed and made an older failure obsolete.
            if (hasEditArtifact(value)) return undefined
            const recovery =
              value.recovery &&
              typeof value.recovery === 'object' &&
              !Array.isArray(value.recovery)
                ? (value.recovery as Record<string, unknown>)
                : undefined
            const recoveryPaths = Array.isArray(recovery?.paths)
              ? recovery.paths.filter(
                  (path): path is string =>
                    typeof path === 'string' && path.length > 0,
                )
              : []
            const failurePaths = Array.isArray(value.failures)
              ? value.failures
                  .filter(
                    (failure): failure is Record<string, unknown> =>
                      Boolean(failure) && typeof failure === 'object',
                  )
                  .map((failure) => failure.path)
                  .filter(
                    (path): path is string =>
                      typeof path === 'string' && path.length > 0,
                  )
              : []
            const paths = [...new Set([...recoveryPaths, ...failurePaths])]
            if (
              paths.length > 0 &&
              (value.requiresFreshRead === true || recovery !== undefined)
            ) {
              const requiresRead = value.requiresFreshRead === true ||
                (value.requiresFreshRead !== false && recovery?.requiresFreshRead !== false)
              const readPaths = new Set<string>()
              for (const later of messages.slice(index + 1)) {
                if (!later || typeof later !== 'object') continue
                const read = later as Record<string, unknown>
                if (read.role !== 'tool' || read.toolName !== 'read_files' || !Array.isArray(read.content)) continue
                for (const part of read.content) {
                  if (!part || typeof part !== 'object') continue
                  const value = (part as Record<string, unknown>).value
                  if (!value || typeof value !== 'object') continue
                  const results = (value as Record<string, unknown>).results
                  if (!Array.isArray(results)) continue
                  for (const result of results) {
                    if (!result || typeof result !== 'object') continue
                    const item = result as Record<string, unknown>
                    if (typeof item.path !== 'string' || item.status === 'error') continue
                    const anchor = item.editAnchor as Record<string, unknown> | undefined
                    const slices = Array.isArray(item.slices) ? item.slices : []
                    if (typeof anchor?.readCapability === 'string' || slices.some((slice) =>
                      slice && typeof slice === 'object' &&
                      typeof (slice as { editAnchor?: { readCapability?: unknown } }).editAnchor?.readCapability === 'string'
                    )) readPaths.add(item.path)
                  }
                }
              }
              const pendingReadPaths = requiresRead ? paths.filter((path) => !readPaths.has(path)) : []
              return {
                paths,
                ...(pendingReadPaths.length !== paths.length && { pendingReadPaths }),
                ...(typeof recovery?.preferredStrategy === 'string'
                  ? { preferredStrategy: recovery.preferredStrategy }
                  : {}),
                ...(typeof value.errorCode === 'string'
                  ? { errorCode: value.errorCode }
                  : {}),
              }
            }
          }
        }
        return undefined
      }

      function buildActionRequiredDirective(targetFiles: string[]): string {
        return `<editor_action_required>This is an implementation task for: ${targetFiles.join(', ')}. No edit_transaction result has been recorded. Continue for one focused turn: read only missing exact context, then make the required edit_transaction. If the request is already satisfied, finish with the documented <editor_noop> source citations; never create a placeholder or no-op edit.</editor_action_required>`
      }

      function excludeEditorControlMessages(messages: unknown[]): unknown[] {
        return messages.filter((message) => {
          if (!message || typeof message !== 'object') return true
          const record = message as Record<string, unknown>
          if (record.role !== 'user') return true
          const content = record.content
          if (typeof content === 'string') {
            return !content.startsWith('<editor_')
          }
          if (!Array.isArray(content)) return true
          return !content.some(
            (part) =>
              Boolean(part) &&
              typeof part === 'object' &&
              typeof (part as Record<string, unknown>).text === 'string' &&
              (part as Record<string, string>).text.startsWith('<editor_'),
          )
        })
      }

      function buildTransactionRecoveryDirective(recovery: {
        paths: string[]
        pendingReadPaths?: string[]
        preferredStrategy?: string
        errorCode?: string
      }): string {
        const strategy = recovery.preferredStrategy
          ? ` Prefer ${recovery.preferredStrategy}.`
          : ''
        const code = recovery.errorCode
          ? ` Failure code: ${recovery.errorCode}.`
          : ''
        const pending = recovery.pendingReadPaths ?? recovery.paths
        const next = pending.length
          ? `Read the exact current source for: ${pending.join(', ')}. Then rebuild the complete transaction from the current reads.`
          : 'Required reads are complete or unnecessary. Rebuild and submit the complete transaction using the current source and capabilities.'
        return `<editor_recovery>The previous edit_transaction needs recovery. ${next} Do not reuse oldString anchors from memory. Submit edits as a real JSON array. For replace_range, copy the current cap.v4 editAnchor.readCapability; for str_replace, copy exact live text and pass that capability as basedOnRead. A write_file overwrite requires whole raw authority from a complete read_files paths read or a confirmed whole-file anchor; a scoped capability cannot authorize it.${strategy}${code}</editor_recovery>`
      }

      function hasCommittedMutationResult(value: Record<string, unknown>): boolean {
        return (
          (value.kind === 'commit_receipt' &&
            value.version === 1 &&
            value.status === 'committed') ||
          (value.kind === 'file_mutation_result' &&
            value.version === 1 &&
            (value.outcome === 'applied' ||
              value.outcome === 'partial' ||
              value.outcome === 'rollback_incomplete'))
        )
      }

      function extractMutationReceipts(messages: unknown[]): Array<{
        operationId: string
        receiptId: string
        paths: string[]
        actionIds: string[]
      }> {
        const receipts: Array<{
          operationId: string
          receiptId: string
          paths: string[]
          actionIds: string[]
        }> = []
        const seen = new Set<string>()
        for (const message of messages) {
          if (!message || typeof message !== 'object') continue
          const record = message as Record<string, unknown>
          if (
            record.role !== 'tool' ||
            !isFileChangingTool(record.toolName as string) ||
            !Array.isArray(record.content)
          ) {
            continue
          }
          for (const part of record.content) {
            if (!part || typeof part !== 'object') continue
            const partRecord = part as Record<string, unknown>
            if (
              partRecord.type !== 'json' ||
              !partRecord.value ||
              typeof partRecord.value !== 'object'
            ) {
              continue
            }
            const value = partRecord.value as Record<string, unknown>
            if (!hasEditArtifact(value)) continue
            const receipt =
              value.kind === 'commit_receipt'
                ? value
                : (value.authorityReceipt as Record<string, unknown>)
            if (
              typeof receipt.operationId !== 'string' ||
              typeof receipt.receiptId !== 'string'
            ) {
              continue
            }
            const key = `${receipt.operationId}:${receipt.receiptId}`
            if (seen.has(key)) continue
            const receiptActions = Array.isArray(receipt.actions)
              ? receipt.actions
              : []
            const paths = new Set<string>()
            const actionIds = new Set<string>()
            const actions = Array.isArray(value.actions) ? value.actions : []
            for (const action of actions) {
              if (!action || typeof action !== 'object') continue
              const entry = action as Record<string, unknown>
              const committed = getCorrelatedReceiptAction(receiptActions, entry)
              const applied =
                value.kind === 'commit_receipt'
                  ? entry.status === 'committed'
                  : entry.outcome === 'applied'
              const path =
                entry.action === 'move' ? entry.destinationPath : entry.path
              if (
                applied &&
                committed?.status === 'committed' &&
                typeof path === 'string' &&
                typeof entry.actionId === 'string'
              ) {
                paths.add(path)
                actionIds.add(entry.actionId)
              }
            }
            if (paths.size === 0) continue
            seen.add(key)
            receipts.push({
              operationId: receipt.operationId,
              receiptId: receipt.receiptId,
              paths: [...paths],
              actionIds: [...actionIds],
            })
          }
        }
        return receipts
      }

      function collectFailureStage(
        messages: unknown[],
        recovery: ReturnType<typeof getPendingTransactionRecovery>,
        recoveryContinuationCount: number,
        stoppedForRepeatedNoAction: boolean,
      ):
        | 'no_edit_transaction'
        | 'invalid_edit_transaction_input'
        | 'edit_transaction_uncommitted'
        | 'edit_recovery_exhausted'
        | 'committed_receipt_unrecognized' {
        let sawEditTransaction = false
        let committedUnrecognized = false
        for (const message of messages) {
          if (!message || typeof message !== 'object') continue
          const record = message as Record<string, unknown>
          if (record.role !== 'tool' || record.toolName !== 'edit_transaction') {
            continue
          }
          sawEditTransaction = true
          const parts = Array.isArray(record.content) ? record.content : []
          for (const part of parts) {
            if (!part || typeof part !== 'object') continue
            const partRecord = part as Record<string, unknown>
            if (
              partRecord.type === 'json' &&
              partRecord.value &&
              typeof partRecord.value === 'object' &&
              hasCommittedMutationResult(partRecord.value as Record<string, unknown>)
            ) {
              committedUnrecognized = true
            }
          }
        }
        // Recovery can stall even when every failed call keeps the model step open.
        if (recovery && (recoveryContinuationCount > 0 || stoppedForRepeatedNoAction)) {
          return 'edit_recovery_exhausted'
        }
        if (committedUnrecognized) return 'committed_receipt_unrecognized'
        if (sawEditTransaction) return 'edit_transaction_uncommitted'
        if (containsMalformedTransactionInput(messages)) {
          return 'invalid_edit_transaction_input'
        }
        return 'no_edit_transaction'
      }

      function containsMalformedTransactionInput(
        value: unknown,
        depth = 0,
      ): boolean {
        if (typeof value === 'string') {
          return /edits[^]{0,160}(?:real JSON array|must be an? array|serialized)/i.test(
            value,
          )
        }
        if (!value || typeof value !== 'object' || depth >= 8) return false
        if (Array.isArray(value)) {
          return value.some((item) =>
            containsMalformedTransactionInput(item, depth + 1),
          )
        }
        return Object.values(value as Record<string, unknown>).some((item) =>
          containsMalformedTransactionInput(item, depth + 1),
        )
      }

      // Called only when `changedFiles.length === 0` (so the status resolves to
      // `blocked`). Produces a deterministic, cheap diagnostic for why no edit
      // landed without inspecting any authority/security internals — just two
      // boolean flags derived from the edit_transaction tool messages, plus any
      // attempted tool-input paths collected via collectToolInputFiles.
      function collectFailedEditReason(
        messages: unknown[],
        attemptedFiles: string[] = [],
      ): string {
        let sawEditTransaction = false
        let committedUnrecognized = false
        for (const message of messages) {
          if (!message || typeof message !== 'object') continue
          const record = message as Record<string, unknown>
          if (
            record.role !== 'tool' ||
            record.toolName !== 'edit_transaction'
          ) {
            continue
          }
          sawEditTransaction = true
          const parts = Array.isArray(record.content) ? record.content : []
          for (const part of parts) {
            if (!part || typeof part !== 'object') continue
            const partRecord = part as Record<string, unknown>
            if (
              partRecord.type !== 'json' ||
              !partRecord.value ||
              typeof partRecord.value !== 'object'
            ) {
              continue
            }
            const value = partRecord.value as Record<string, unknown>
            if (
              (value.kind === 'commit_receipt' &&
                value.version === 1 &&
                value.status === 'committed') ||
              (value.kind === 'file_mutation_result' &&
                value.version === 1 &&
                (value.outcome === 'applied' || value.outcome === 'partial'))
            ) {
              committedUnrecognized = true
            }
          }
        }
        const attemptedNote =
          attemptedFiles.length > 0
            ? ` Attempted paths: ${attemptedFiles.join(', ')}.`
            : ''
        if (committedUnrecognized) {
          return `edit_transaction committed but the change was not recognized as an edited file. Check that the receipt finalHashes/actions all correlate and the target path matches what you intended to change.${attemptedNote}`
        }
        if (sawEditTransaction) {
          return `edit_transaction was attempted but no edit committed. Re-read the exact target range (or the failure diagnostic capability) and retry with a precise anchor.${attemptedNote}`
        }
        return `no edit_transaction was submitted; no file changes were produced.${attemptedNote}`
      }

      // Walks assistant tool-call inputs with collectToolInputFiles so the
      // gate-files helper stays live inside handleSteps (parity with base2).
      // Results are diagnostic-only and must not drive changedFiles/status.
      function extractAttemptedEditFiles(messages: unknown[]): string[] {
        const files = new Set<string>()
        for (const message of messages) {
          if (!message || typeof message !== 'object') continue
          const record = message as Record<string, unknown>
          if (record.role !== 'assistant' || !Array.isArray(record.content)) {
            continue
          }
          for (const part of record.content) {
            if (!part || typeof part !== 'object') continue
            const toolCall = part as Record<string, unknown>
            if (
              toolCall.type === 'tool-call' &&
              typeof toolCall.toolName === 'string' &&
              isFileChangingTool(toolCall.toolName)
            ) {
              collectToolInputFiles(toolCall.input, files)
            }
          }
        }
        return [...files]
      }

      // NOTE: these helpers are inlined here (rather than imported from
      // agents/base2/gate-files) because `handleSteps` is serialized via
      // `.toString()` and reconstructed with `new Function(...)`, which drops
      // the module closure. Any module-scope reference would be `undefined`
      // at runtime. Keep these in sync with agents/base2/gate-files.ts and
      // the parallel inline copies in agents/base2/base2.ts.
      function isFileChangingTool(toolName: string): boolean {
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

      function collectToolInputFiles(input: unknown, out: Set<string>): void {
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

      // Mutation evidence is accepted only from canonical committed receipts.
      // For partial results, each applied action is correlated independently so
      // a committed subset remains reportable without trusting failed actions.
      function getCorrelatedReceiptAction(
        receiptActions: unknown[],
        action: Record<string, unknown>,
      ): Record<string, unknown> | null {
        if (
          !Number.isInteger(action.index) ||
          (action.index as number) < 0 ||
          typeof action.actionId !== 'string' ||
          action.actionId.length === 0
        ) {
          return null
        }
        const indexMatches = receiptActions.filter(
          (candidate) =>
            candidate &&
            typeof candidate === 'object' &&
            (candidate as Record<string, unknown>).index === action.index,
        )
        const actionIdMatches = receiptActions.filter(
          (candidate) =>
            candidate &&
            typeof candidate === 'object' &&
            (candidate as Record<string, unknown>).actionId === action.actionId,
        )
        return indexMatches.length === 1 &&
          actionIdMatches.length === 1 &&
          indexMatches[0] === actionIdMatches[0]
          ? (indexMatches[0] as Record<string, unknown>)
          : null
      }

      function hasEditArtifact(record: Record<string, unknown>): boolean {
        const actions = Array.isArray(record.actions) ? record.actions : []
        const receipt =
          record.kind === 'commit_receipt'
            ? record
            : record.authorityReceipt &&
                typeof record.authorityReceipt === 'object' &&
                !Array.isArray(record.authorityReceipt)
              ? (record.authorityReceipt as Record<string, unknown>)
              : null
        const receiptActions =
          receipt && Array.isArray(receipt.actions) ? receipt.actions : []
        const finalHashes =
          receipt &&
          receipt.finalHashes &&
          typeof receipt.finalHashes === 'object' &&
          !Array.isArray(receipt.finalHashes)
            ? (receipt.finalHashes as Record<string, unknown>)
            : null
        const validEnvelope =
          receipt !== null &&
          receipt.kind === 'commit_receipt' &&
          receipt.version === 1 &&
          receipt.status === 'committed' &&
          typeof receipt.operationId === 'string' &&
          receipt.operationId.length > 0 &&
          typeof receipt.receiptId === 'string' &&
          receipt.receiptId.length > 0 &&
          typeof receipt.callId === 'string' &&
          receipt.callId.length > 0 &&
          typeof receipt.authorityTier === 'string' &&
          receipt.authorityTier.length > 0 &&
          Array.isArray(receipt.actions) &&
          finalHashes !== null &&
          (record.kind === 'commit_receipt' ||
            (record.kind === 'file_mutation_result' &&
              record.version === 1 &&
              // Canonical accepted-outcome set (agents/base2/gate-files.ts via
              // getConfirmedAppliedActionsV1): a partially rolled-back edit
              // still touched disk, so it must enter the changed-file set.
              (record.outcome === 'applied' ||
                record.outcome === 'partial' ||
                record.outcome === 'rollback_incomplete') &&
              record.operationId === receipt.operationId &&
              record.receiptId === receipt.receiptId &&
              record.authorityTier === receipt.authorityTier &&
              Array.isArray(record.errors) &&
              Array.isArray(record.freshCapabilities)))
        if (!validEnvelope) return false
        return actions.some((action) => {
          if (!action || typeof action !== 'object') return false
          const entry = action as Record<string, unknown>
          const committed = getCorrelatedReceiptAction(receiptActions, entry)
          const applied =
            record.kind === 'commit_receipt'
              ? entry.status === 'committed'
              : entry.outcome === 'applied'
          const path =
            entry.action === 'move' ? entry.destinationPath : entry.path
          const effectivePath =
            typeof path === 'string' && path.length > 0 ? path : null
          return (
            applied &&
            typeof entry.path === 'string' &&
            entry.path.length > 0 &&
            typeof entry.actionId === 'string' &&
            committed?.status === 'committed' &&
            committed.actionId === entry.actionId &&
            committed.action === entry.action &&
            committed.path === entry.path &&
            committed.destinationPath === entry.destinationPath &&
            committed.afterHash === entry.afterHash &&
            effectivePath !== null &&
            finalHashes[effectivePath] === entry.afterHash
          )
        })
      }

      function visit(
        value: unknown,
        out: Set<string>,
        allowEditArtifacts = false,
      ): void {
        if (!value) return
        if (Array.isArray(value)) {
          for (const item of value) visit(item, out, allowEditArtifacts)
          return
        }
        if (typeof value !== 'object') return

        const record = value as Record<string, unknown>
        if (record.role === 'tool') {
          if (
            typeof record.toolName === 'string' &&
            isFileChangingTool(record.toolName)
          ) {
            visit(record.content, out, true)
          }
          return
        }
        if (!allowEditArtifacts) {
          for (const nested of Object.values(record)) visit(nested, out, false)
          return
        }
        if (record.type === 'json' && 'value' in record) {
          visit(record.value, out, true)
          return
        }
        if (!hasEditArtifact(record)) return

        const receipt =
          record.kind === 'commit_receipt'
            ? record
            : (record.authorityReceipt as Record<string, unknown>)
        const receiptActions = receipt.actions as Array<Record<string, unknown>>
        const finalHashes = receipt.finalHashes as Record<string, unknown>
        for (const action of record.actions as Array<Record<string, unknown>>) {
          const committed = getCorrelatedReceiptAction(receiptActions, action)
          const applied =
            record.kind === 'commit_receipt'
              ? action.status === 'committed'
              : action.outcome === 'applied'
          const path =
            action.action === 'move' ? action.destinationPath : action.path
          const effectivePath =
            typeof path === 'string' && path.length > 0 ? path : null
          const correlated =
            applied &&
            typeof action.path === 'string' &&
            action.path.length > 0 &&
            committed?.status === 'committed' &&
            committed.actionId === action.actionId &&
            committed.action === action.action &&
            committed.path === action.path &&
            committed.destinationPath === action.destinationPath &&
            committed.afterHash === action.afterHash &&
            effectivePath !== null &&
            finalHashes[effectivePath] === action.afterHash
          if (!correlated || effectivePath === null) continue
          out.add(effectivePath)
        }
      }

      function buildTargetFileProgress(
        targetFiles: string[],
        changedFiles: string[],
      ):
        | {
            targetFiles: string[]
            changedTargetFiles: string[]
            pendingTargetFiles: string[]
          }
        | undefined {
        if (targetFiles.length === 0) return undefined
        const changedFileSet = new Set(changedFiles.map(normalizeFilePath))
        const changedTargetFiles = targetFiles.filter((file) =>
          changedFileSet.has(normalizeFilePath(file)),
        )
        const pendingTargetFiles = targetFiles.filter(
          (file) => !changedFileSet.has(normalizeFilePath(file)),
        )
        return { targetFiles, changedTargetFiles, pendingTargetFiles }
      }

      function extractTargetFiles(
        prompt: unknown,
        initialMessageHistory: unknown[],
      ): string[] {
        const texts: string[] = []
        collectText(prompt, texts)
        collectText(initialMessageHistory, texts)
        const files = new Set<string>()
        for (const text of texts) {
          collectTargetFilesFromText(text, files)
        }
        return [...files]
      }

      function collectTargetFilesFromText(
        text: string,
        files: Set<string>,
      ): void {
        const targetFilesSection = text.match(
          /(?:^|\n)\s*(?:#{1,4}\s+)?Target files?\s*:?\s*\n([\s\S]*?)(?=\n\s*(?:#{1,4}\s+\S|\S[^\n]*:)|$)/i,
        )
        if (targetFilesSection) {
          for (const line of targetFilesSection[1].split(/\r?\n/)) {
            const match = line.match(
              /(?:^|[-*]\s+)(`?)([^`\s]+\.[A-Za-z][\w.-]*)\1/,
            )
            if (match) addTargetFile(match[2], files)
          }
        }
      }

      function addTargetFile(file: string, files: Set<string>): void {
        const normalized = normalizeFilePath(file)
        if (normalized) files.add(normalized)
      }

      function normalizeFilePath(file: string): string {
        let normalized = file.trim().replace(/\\/g, '/')
        if (!normalized) return ''
        if (normalized.startsWith('file://')) {
          normalized = normalized.slice('file://'.length)
        }
        while (normalized.startsWith('./')) {
          normalized = normalized.slice(2)
        }
        return normalized.replace(/[),.;:]+$/, '')
      }

      function collectText(value: unknown, texts: string[]): void {
        if (typeof value === 'string') {
          texts.push(value)
          return
        }
        if (!value) return
        if (Array.isArray(value)) {
          for (const item of value) collectText(item, texts)
          return
        }
        if (typeof value !== 'object') return
        const record = value as Record<string, unknown>
        collectText(record.text, texts)
        collectText(record.content, texts)
        collectText(record.prompt, texts)
      }

      // Collects bullet/numbered items under brief headings matching
      // `headingPattern` (e.g. "## Requirements", "Acceptance criteria:") so
      // requirement/criteria receipt rows name the exact brief lines they
      // address instead of hardcoded empty arrays. Bounded: max 50 items of
      // 300 chars each, deduped preserving first-seen order. Self-contained
      // inline helper (handleSteps is serialized via toString/new Function).
      function extractBriefListItems(
        history: unknown[],
        headingPattern: RegExp,
      ): string[] {
        const texts: string[] = []
        collectText(prompt, texts)
        collectText(history, texts)
        const headingLine = new RegExp(
          '^(?:#{1,4}\\s+)?\\s*(?:' +
            headingPattern.source +
            ')\\s*(?::\\s*)?$',
          'i',
        )
        const nextHeadingLike = /^(?:#{1,4}\s+)?\S[^:]*:\s*$|^(?:#{1,4}\s+)\S/
        const items: string[] = []
        const seen = new Set<string>()
        for (const text of texts) {
          let inSection = false
          for (const rawLine of text.split(/\r?\n/)) {
            const line = rawLine.trim()
            if (!line) continue
            if (headingLine.test(line)) {
              inSection = true
              continue
            }
            if (nextHeadingLike.test(rawLine)) {
              inSection = false
              continue
            }
            if (!inSection) continue
            const bullet = rawLine.match(/^\s*(?:[-*]|\d+[.)])\s+(.*)$/)
            if (!bullet) continue
            const cleaned = bullet[1]
              .trim()
              .replace(/`+/g, '')
              .replace(/[.,;:]+$/, '')
              .trim()
            if (!cleaned || seen.has(cleaned)) continue
            seen.add(cleaned)
            items.push(cleaned.length > 300 ? cleaned.slice(0, 300) : cleaned)
            if (items.length >= 50) return items
          }
        }
        return items
      }

      // Maps changed paths onto the validation commands for the workspace
      // that owns them so requestedValidation names exactly the checks that
      // cover the committed diff. Deduped preserving first-seen order, capped
      // at 6 commands. Self-contained inline helper (see NOTE above).
      function inferValidationCommands(files: string[]): string[] {
        const commands: string[] = []
        const seen = new Set<string>()
        const addCommand = (command: string): void => {
          if (commands.length >= 6 || seen.has(command)) return
          seen.add(command)
          commands.push(command)
        }
        for (const file of files) {
          const path = normalizeFilePath(file)
          if (!path) continue
          const packageMatch = path.match(
            /^packages\/([^/]+)\/(?:src|__tests__)\//,
          )
          if (packageMatch) {
            addCommand(
              `cd packages/${packageMatch[1]} && bun run typecheck && bun test`,
            )
            continue
          }
          if (
            path.startsWith('agents/') &&
            !path.startsWith('agents/__tests__/')
          ) {
            addCommand('cd agents && bun run typecheck && bun test')
            continue
          }
          if (path.startsWith('common/src/')) {
            addCommand('cd common && bun run typecheck && bun test')
            continue
          }
          if (path.startsWith('cli/src/')) {
            addCommand('cd cli && bun run typecheck && bun test')
            continue
          }
          if (/\.py$/.test(path)) addCommand('pytest')
          else if (/\.go$/.test(path)) addCommand('go test ./...')
          else if (/\.rs$/.test(path)) addCommand('cargo test')
          else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(path))
            addCommand('bun test')
        }
        return commands
      }
    },
  } satisfies Omit<AgentDefinition, 'id'>
}

const definition = {
  ...createCodeEditor({ model: 'opus' }),
  id: 'editor',
}
export default definition
