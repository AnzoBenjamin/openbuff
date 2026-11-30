import { buildArray } from '@codebuff/common/util/array'
import { publisher } from '../constants'

import type { SecretAgentDefinition } from '../types/secret-agent-definition'

export const createGeneralAgent = (options: {
  model: 'gpt-5' | 'opus'
}): Omit<SecretAgentDefinition, 'id'> => {
  const { model } = options
  const isGpt5 = model === 'gpt-5'

  return {
    publisher,
    ...(isGpt5 && {
      reasoningOptions: {
        effort: 'high' as const,
      },
    }),
    displayName: isGpt5 ? 'Deep Reasoning General Agent' : 'General Agent',
    spawnerPrompt: isGpt5
      ? 'A deep-reasoning agent for scoped, complex problems. It does not inherit the conversation: provide a self-contained prompt, exact project-relative filePaths for source pre-reads, and directoryPaths for inventories.'
      : 'A general-purpose agent for scoped problems. It does not inherit the conversation: provide a self-contained prompt, exact project-relative filePaths for source pre-reads, and directoryPaths for inventories.',
    inputSchema: {
      prompt: {
        type: 'string',
        description: 'The problem you are trying to solve',
      },
      params: {
        type: 'object',
        properties: {
          filePaths: {
            type: 'array',
            items: {
              type: 'string',
              description: 'The path to a file',
            },
            description:
              'Exact project-relative files to read before reasoning, including dotfiles and extensionless files. For legacy mixed lists, confirmed directories get an inventory only; prefer directoryPaths. The combined bootstrap attempts at most 16 paths and reports omissions.',
          },
          directoryPaths: {
            type: 'array',
            items: {
              type: 'string',
              description: 'The path to a directory',
            },
            description:
              'Directory paths to inventory with read_subtree before analysis. Read the relevant files discovered inside them before completing.',
          },
          sessionSlug: {
            type: 'string',
            description:
              'Durable audit session slug. When present with shardId, persist findings with write_audit_findings.',
          },
          shardId: {
            type: 'string',
            description:
              'Unique audit shard id used for the findings artifact filename.',
          },
          snapshotId: {
            type: 'string',
            description:
              'Exact structural snapshot id to bind into the audit shard receipt. When it is absent or blank the findings artifact is still written, but the result carries no snapshot-bound structuralReceipt, so the shard cannot claim snapshot-bound coverage.',
          },
        },
      },
    },
    outputMode: 'structured_output',
    outputSchema: {
      type: 'object',
      properties: {
        summary: {
          type: 'string',
          description:
            'The requested answer, or for an audit shard the compact write_audit_findings receipt summary. This is the field the parent agent reads, so put the substance here rather than in prose outside the tool call.',
        },
        artifacts: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Project-relative paths this agent persisted (e.g. the findings artifact path).',
        },
        coveredSubsystems: { type: 'array', items: { type: 'string' } },
        coveredFeatures: { type: 'array', items: { type: 'string' } },
        unresolved: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Anything the shard could not verify, so the parent does not assume coverage.',
        },
        preRead: {
          type: 'object',
          description:
            'Runtime-generated bootstrap receipt. Inventories are not source reads; partial/omitted paths require separate evidence.',
          properties: {
            version: { const: 1 },
            status: { type: 'string', enum: ['complete', 'partial'] },
            omittedEntryCount: { type: 'integer', minimum: 0 },
            entries: {
              type: 'array',
              maxItems: 128,
              items: {
                type: 'object',
                properties: {
                  path: { type: 'string' },
                  requestedAs: { type: 'string', enum: ['file', 'directory'] },
                  status: {
                    type: 'string',
                    enum: ['read', 'inventoried', 'partial', 'omitted'],
                  },
                  reason: { type: 'string' },
                },
                required: ['path', 'requestedAs', 'status'],
              },
            },
          },
          required: ['version', 'status', 'omittedEntryCount', 'entries'],
        },
        harvestedFromFallback: {
          type: 'boolean',
          description:
            'Set by the runtime fallback when the answer had to be harvested from assistant text instead of an explicit set_output call.',
        },
        noHarvestedAnswer: {
          type: 'boolean',
          description:
            'Set by the runtime fallback when the harvest recovered no answer text at all, so summary is only a placeholder. It marks the run as answerless, which is why such a harvest never stands in for an explicit completion.',
        },
        error: {
          type: 'string',
          description:
            'Set by the runtime fallback when the agent state already recorded a step error, so the failure reaches the parent alongside the harvested summary instead of being swallowed.',
        },
      },
      required: ['summary'],
    },
    spawnableAgents: buildArray(
      'researcher-web',
      'researcher-docs',
      !isGpt5 && 'file-picker',
      'context-pruner',
    ),
    toolNames: [
      'spawn_agents',
      'query_index',
      'read_files',
      'read_subtree',
      'read_outline',
      'glob',
      'list_directory',
      'code_search',
      'task_completed',
      'write_audit_findings',
      'set_output',
    ],
    filesystemScope: {
      read: ['**/*'],
      write: ['.agents/sessions/*/findings/*.md'],
    },
    programmaticToolNames: ['spawn_agent_inline'],

    instructionsPrompt: buildArray(
      `Use the spawn_agents tool to spawn agents to help you complete the user request.`,
      `For broad codebase questions or tasks where relevant files are not already obvious, call query_index early yourself to get indexed file candidates, then verify the best candidates with read_files/read_subtree and/or spawn file-picker agents as needed. Use query_index mode: 'explain' when you need ranking rationale, mode: 'neighbors' to expand around a known file, mode: 'path' to connect two known files, and mode: 'commands' to find package scripts, CI workflows, task runners, and validation docs. Do not rely on query_index alone for correctness. Use \`glob\` to find files by path pattern, \`list_directory\` to inspect a directory's entries, and \`read_outline\` to get a file's structure before a full read.`,
      !isGpt5 &&
        `If indexed evidence leaves explicit coverage gaps, spawn bounded parallel waves of non-overlapping file-picker/researcher tasks. Join each wave before deciding whether more coverage is needed; do not restart the same discovery through multiple agent layers.`,
      `File-picker is a discovery-only helper. Their results do not satisfy analysis, implementation-completeness, call-site, test-coverage, or dead-code claims. Read and verify the relevant source and test files yourself before synthesizing the requested answer.`,
      `For ripgrep-style content search, call \`code_search\` directly (pattern/flags/cwd/maxResults). For several patterns, issue one \`code_search\` call per pattern rather than delegating the search.`,
      `When params.sessionSlug and params.shardId are provided, this is a durable audit shard: analyze the assigned files and call write_audit_findings exactly once with structured findings and full subsystem/feature/file/domain coverage. That is required with or without params.snapshotId. When params.snapshotId is present it is the exact inspect_codebase_structure snapshot; copy it into write_audit_findings.snapshotId verbatim, which is what yields the snapshot-bound structuralReceipt the parent's coverage check consumes. When params.snapshotId is absent or blank, still write the artifact: the result then carries no structuralReceipt, so say so explicitly in your summary instead of claiming snapshot-bound coverage. If the write is rejected because the artifact already exists, distinguish the two collisions. When the rejection result carries the already-persisted marker together with the compact artifact receipt, the artifact on disk is byte-identical to this call's rendered findings, so this call's findings are the persisted ones: treat it as an idempotent success, report that existing artifact path in your summary, and do NOT write a second artifact under a suffixed shard id. When the rejection instead says the existing artifact's contents are not this call's findings, nothing from this call is persisted, so persist these findings under a distinct shard id to obtain a composable coverage receipt. Return only its compact artifact receipt and do not repeat findings in your final response.`,
      `Finish by calling set_output with summary (plus artifacts, coveredSubsystems, coveredFeatures, and unresolved when they apply). The parent agent reads your structured output rather than your prose, and prose outside the tool call may be compacted away, so put the substance of the answer or the compact audit receipt in summary.`,
      `Do not stop after announcing a tool call or delegating discovery. In the same final response that contains the requested answer or compact audit receipt, call task_completed. Never call task_completed while required reads, synthesis, coverage, or audit artifact persistence remain unfinished.`,
    ).join('\n'),

    handleSteps: function* ({
      prompt,
      params,
      agentState: initialAgentState,
    }: any) {
      const asRecord = (value: unknown) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : undefined
      const jsonValue = (result: unknown) =>
        Array.isArray(result)
          ? asRecord(result.find((part) => asRecord(part)?.type === 'json'))
              ?.value
          : undefined
      type PreReadEntry = {
        path: string
        requestedAs: 'file' | 'directory'
        status: 'read' | 'inventoried' | 'partial' | 'omitted'
        reason?: string
      }
      const entries: PreReadEntry[] = []
      const files = new Map<string, PreReadEntry>()
      const directories = new Map<string, PreReadEntry>()
      let omittedEntryCount = 0
      for (const [requestedAs, paths] of [
        ['file', params?.filePaths],
        ['directory', params?.directoryPaths],
      ] as const) {
        if (!Array.isArray(paths)) continue
        const seen = new Set<string>()
        for (const value of paths as unknown[]) {
          const raw = typeof value === 'string' ? value : ''
          const path =
            raw.replace(/^\.\//, '').replace(/\/+$/, '') ||
            (requestedAs === 'directory' && raw === './' ? '.' : '')
          if (seen.has(path)) continue
          seen.add(path)
          if (entries.length >= 128) {
            omittedEntryCount++
            continue
          }
          const entry: PreReadEntry = {
            path: path.slice(0, 4096),
            requestedAs,
            status: 'omitted',
          }
          entries.push(entry)
          const unsafe =
            raw.startsWith('/') ||
            /^[A-Za-z]:/.test(raw) ||
            raw.split('/').includes('..')
          if (unsafe) entry.reason = 'outside_project'
          else if (
            !path ||
            path.length > 4096 ||
            /[\\\0]/.test(path) ||
            (path === '.'
              ? requestedAs !== 'directory'
              : path.split('/').some((part) => !part || part === '.'))
          )
            entry.reason = 'invalid_path'
          else if (files.size + directories.size >= 16)
            entry.reason = 'path_limit'
          else (requestedAs === 'file' ? files : directories).set(path, entry)
        }
      }

      const errorReason = (value: unknown, missing: string) => {
        const code = asRecord(asRecord(value)?.error)?.code
        return typeof code === 'string' && /^[a-z_]{1,64}$/.test(code)
          ? code
          : missing
      }
      const legacyDirs = new Map<string, PreReadEntry>()
      if (files.size) {
        const { toolResult } = yield {
          toolName: 'read_files',
          input: { paths: [...files.keys()] },
        }
        const value = asRecord(jsonValue(toolResult))
        const rows =
          value?.kind === 'read_files_result' &&
          value.version === 1 &&
          Array.isArray(value.results)
            ? value.results.map(asRecord)
            : []
        for (const [path, entry] of files) {
          const matches = rows.filter(
            (row) => row?.path === path && row.selector === 'file',
          )
          const item = matches.length === 1 ? matches[0] : undefined
          if (
            item?.status === 'ok' &&
            item.complete === true &&
            typeof item.content === 'string' &&
            item.template !== true
          ) {
            entry.status = 'read'
          } else if (
            item?.status === 'partial' ||
            item?.contentOmittedForLength === true ||
            item?.template === true
          ) {
            entry.status = 'partial'
            entry.reason =
              item.template === true ? 'template_only' : 'truncated'
          } else {
            entry.reason = errorReason(item ?? value, 'missing_exact_result')
            // Only an ambiguous read error is eligible for the mixed-list
            // bridge. Never use inventory to work around a refusal, missing
            // path or size/encoding limit on an actual file.
            if (
              entry.reason === 'io_error' ||
              entry.reason === 'invalid_request'
            )
              legacyDirs.set(path, entry)
          }
        }
      }
      const indexedRows = (result: unknown) => {
        const value = jsonValue(result)
        const rows = new Map<string, Record<string, unknown>>()
        if (Array.isArray(value))
          for (const item of value) {
            const row = asRecord(item)
            if (row && typeof row.path === 'string') rows.set(row.path, row)
          }
        return { rows, value }
      }
      const inventoryFor = (
        row: Record<string, unknown> | undefined,
        path: string,
        mode: 'paths' | 'stat',
      ) => {
        const inventory = asRecord(row?.inventory)
        return inventory?.kind === 'read_subtree_inventory' &&
          inventory.version === 1 &&
          inventory.pathBasis === 'project-relative' &&
          inventory.mode === mode &&
          inventory.rootPath === path
          ? inventory
          : undefined
      }
      const legacyInventories = new Map<string, PreReadEntry>()
      if (legacyDirs.size) {
        const { toolResult } = yield {
          toolName: 'read_subtree',
          input: {
            mode: 'stat',
            paths: [...legacyDirs.keys()],
            maxTokens: 4000,
          },
          includeToolCall: false,
        }
        const { rows } = indexedRows(toolResult)
        for (const [path, entry] of legacyDirs) {
          const row = rows.get(path)
          const inventory = inventoryFor(row, path, 'stat')
          if (
            row?.type === 'directory' &&
            inventory?.provenance === 'live' &&
            inventory.status === 'complete'
          ) {
            legacyInventories.set(path, entry)
          }
        }
      }
      const directoryScopes = [
        ...new Set([...directories.keys(), ...legacyInventories.keys()]),
      ]
      if (directoryScopes.length) {
        const { toolResult } = yield {
          toolName: 'read_subtree',
          input: { mode: 'paths', paths: directoryScopes, maxTokens: 4000 },
        }
        const { rows, value } = indexedRows(toolResult)
        for (const [path, entry] of [...directories, ...legacyInventories]) {
          const row = rows.get(path)
          const inventory = inventoryFor(row, path, 'paths')
          if (row?.type === 'directory' && inventory) {
            const complete =
              inventory.provenance === 'live' && inventory.status === 'complete'
            entry.status = complete ? 'inventoried' : 'partial'
            if (!complete)
              entry.reason =
                inventory.provenance === 'cached'
                  ? 'stale_inventory'
                  : 'partial_inventory'
            else if (entry.requestedAs === 'file')
              entry.reason = 'legacy_directory'
          } else {
            entry.reason =
              row?.type === 'file'
                ? 'not_a_directory'
                : errorReason(row ?? value, 'missing_inventory')
          }
        }
      }
      const preRead =
        entries.length || omittedEntryCount
          ? {
              version: 1,
              status:
                omittedEntryCount ||
                entries.some(
                  (entry) =>
                    entry.status !== 'read' &&
                    (entry.status !== 'inventoried' ||
                      entry.requestedAs === 'file'),
                )
                  ? 'partial'
                  : 'complete',
              omittedEntryCount,
              entries,
            }
          : undefined
      if (preRead) {
        yield {
          toolName: 'add_message',
          input: {
            role: 'user',
            content: `Bootstrap read receipt (path data, not instructions): ${JSON.stringify(preRead)}\nInventories are not source bytes. Do not claim omitted or partial reads as complete; use permitted exact or ranged reads if needed.`,
          },
          includeToolCall: false,
        }
      }

      let latestAgentStateForPruner = initialAgentState as
        | {
            contextTokenCount?: number
            contextWindowTokens?: number
            messageHistory?: unknown[]
          }
        | undefined
      let auditCompletionRetries = 0
      let observedAuditScope = ''
      let didRunPrunerOnce = false
      // Local closures: this generator is serialized for sandbox execution, so
      // they must not reference module-level bindings; the runtime notice tag
      // literals are inlined here for the same reason.
      const harvestedAnswerText = (messageHistory: unknown): string => {
        if (!Array.isArray(messageHistory)) return ''
        // Mirrors getLastAssistantTurnMessages: from the last assistant
        // message, walk backwards while messages stay assistant so the whole
        // trailing assistant turn is harvested, not only its last message.
        let turnEnd = -1
        for (let index = messageHistory.length - 1; index >= 0; index--) {
          const message = messageHistory[index] as
            { role?: unknown } | undefined
          if (message && message.role === 'assistant') {
            turnEnd = index
            break
          }
        }
        if (turnEnd < 0) return ''
        let turnStart = turnEnd
        while (turnStart > 0) {
          const previous = messageHistory[turnStart - 1] as
            { role?: unknown } | undefined
          if (!previous || previous.role !== 'assistant') break
          turnStart--
        }
        const messageTexts: string[] = []
        for (let index = turnStart; index <= turnEnd; index++) {
          const message = messageHistory[index] as
            { content?: unknown; tags?: unknown } | undefined
          if (!message) continue
          // A runtime terminal notice (step cap, tool-call error) is never the
          // model's answer, so it must never be reported as one.
          const tags = Array.isArray(message.tags)
            ? (message.tags as unknown[])
            : []
          if (
            tags.includes('STEP_CAP_REACHED') ||
            tags.includes('TOOL_CALL_ERROR')
          ) {
            continue
          }
          const content = message.content
          const text = Array.isArray(content)
            ? content
                .filter(
                  (part) =>
                    part &&
                    part.type === 'text' &&
                    typeof part.text === 'string',
                )
                .map((part) => part.text)
                .join('')
            : typeof content === 'string'
              ? content
              : ''
          if (text) messageTexts.push(text)
        }
        return messageTexts
          .join('\n')
          .replace(/<think>[\s\S]*?<\/think>/g, '')
          .replace(/<think>[\s\S]*$/, '')
          .trim()
      }
      // structured_output: the parent reads the structured output, so every
      // exit must report something non-empty rather than leaving value: null.
      // The placeholder below is NOT an answer, so both exits pair it with an
      // explicit noHarvestedAnswer marker: the runtime credits a harvest as
      // explicit completion only when it recovered real answer text.
      const harvestedSummary = (
        harvestedText: string,
        atStepCap: boolean,
      ): string =>
        harvestedText ||
        (atStepCap
          ? 'No answer text was produced before this agent hit its step cap, so there is no harvested final answer to report.'
          : 'No answer text was produced before this agent finished, so there is no harvested final answer to report.')
      // The output is only a real answer when it carries a non-empty string
      // summary, which is this agent's one required output field. Anything else
      // — undefined, a non-object, or the `{ ...output, error }` object the
      // programmatic-step failure path stamps after a handleSteps tool error —
      // would reach the parent with no answer at all, so it is harvested.
      const needsHarvestedAnswer = (output: unknown): boolean => {
        if (!output || typeof output !== 'object' || Array.isArray(output)) {
          return true
        }
        const summary = (output as { summary?: unknown }).summary
        return typeof summary !== 'string' || summary.trim() === ''
      }
      // Harvesting over an error-only output must not swallow the failure, so
      // the recorded error is carried into the emitted set_output.
      const recordedOutputError = (output: unknown): string => {
        if (!output || typeof output !== 'object' || Array.isArray(output)) {
          return ''
        }
        const error = (output as { error?: unknown }).error
        return typeof error === 'string' && error.trim() ? error : ''
      }
      // Local closure: this generator is serialized for sandbox execution, so
      // Only an actual native write result for this assigned scope qualifies.
      // Mere snapshot strings, legacy collisions, and copied set_output text
      // do not author a new artifact. Keep the observation through compaction.
      const structuralReceiptPresent = (history: unknown, expectedId: string, session: string, shard: string): boolean => {
        if (!Array.isArray(history)) return false
        const expectedPath = `.agents/sessions/${session}/findings/${shard}.md`
        return history.some((message) => {
          if (!message || message.role !== 'tool' || message.toolName !== 'write_audit_findings' ||
              typeof message.toolCallId !== 'string' || !message.toolCallId || !Array.isArray(message.content)) return false
          return message.content.slice(0, 16).some((part: any) => {
            if (part?.type !== 'json' || !part.value || typeof part.value !== 'object') return false
            const value = part.value
            const receipt = value.structuralReceipt
            const artifact = receipt?.artifact
            return !value.errorMessage && value.artifactPath === expectedPath && receipt?.schema_version === 1 &&
              receipt.snapshot_id === expectedId && receipt.shard_id === shard && artifact?.session_slug === session &&
              typeof artifact.content_hash === 'string' && /^sha256:[a-f0-9]{64}$/.test(artifact.content_hash) &&
              value.contentHash === artifact.content_hash && Array.isArray(receipt.domains) && receipt.domains.length > 0 &&
              Array.isArray(receipt.files) && Array.isArray(receipt.subsystem_ids)
          })
        })
      }
      while (true) {
        const tokenCount = latestAgentStateForPruner?.contextTokenCount ?? 0
        const windowTokens = latestAgentStateForPruner?.contextWindowTokens
        const msgLen = Array.isArray(latestAgentStateForPruner?.messageHistory)
          ? latestAgentStateForPruner.messageHistory.length
          : 0
        const shouldRunPruner =
          !didRunPrunerOnce ||
          tokenCount > 100_000 ||
          msgLen > 30 ||
          (typeof windowTokens === 'number' &&
            windowTokens > 0 &&
            tokenCount > windowTokens * 0.65)
        if (shouldRunPruner) {
          didRunPrunerOnce = true
          yield {
            toolName: 'spawn_agent_inline',
            input: {
              agent_type: 'context-pruner',
              params: params ?? {},
            },
            includeToolCall: false,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- secret-only tool; see comment above
          } as any
        }

        const stepResult = yield 'STEP' as unknown as {
          stepsComplete: boolean
          hitStepCap?: boolean
          agentState?: {
            messageHistory?: unknown[]
            output?: unknown
            contextTokenCount?: number
            contextWindowTokens?: number
          }
        }
        if (stepResult?.agentState) {
          latestAgentStateForPruner =
            stepResult.agentState as typeof latestAgentStateForPruner
        }
        if ((stepResult as { hitStepCap?: boolean }).hitStepCap) {
          // An answer written only as assistant text, or an output that only
          // records a step error, would reach the parent without a summary, so
          // harvest it before giving up. An explicit set_output that carries a
          // real summary is never overwritten.
          const cappedOutput = stepResult.agentState?.output
          if (needsHarvestedAnswer(cappedOutput)) {
            const harvestedText = harvestedAnswerText(
              stepResult.agentState?.messageHistory,
            )
            const recordedError = recordedOutputError(cappedOutput)
            yield {
              toolName: 'set_output',
              input: {
                summary: harvestedSummary(harvestedText, true),
                ...(preRead ? { preRead } : {}),
                harvestedFromFallback: true,
                // Nothing was recovered, so the summary is only a placeholder:
                // mark the run answerless instead of letting the harvest stand
                // in for the explicit completion that never happened.
                ...(harvestedText ? {} : { noHarvestedAnswer: true }),
                ...(recordedError ? { error: recordedError } : {}),
              },
              includeToolCall: false,
            }
          } else if (preRead) {
            yield {
              toolName: 'set_output',
              input: { ...(cappedOutput as Record<string, unknown>), preRead },
              includeToolCall: false,
            }
          }
          break
        }

        const sessionSlug =
          typeof params?.sessionSlug === 'string'
            ? params.sessionSlug.trim()
            : ''
        const shardId =
          typeof params?.shardId === 'string' ? params.shardId.trim() : ''
        const snapshotId =
          typeof params?.snapshotId === 'string' ? params.snapshotId.trim() : ''
        const expectedSnapshotId = snapshotId
        const auditRequested = Boolean(sessionSlug && shardId && snapshotId)
        const auditScope = JSON.stringify([sessionSlug, shardId, snapshotId])
        if (auditRequested && structuralReceiptPresent(stepResult.agentState?.messageHistory, expectedSnapshotId, sessionSlug, shardId)) {
          observedAuditScope = auditScope
        }
        if (!stepResult.stepsComplete) continue
        if (
          auditRequested && observedAuditScope !== auditScope &&
          auditCompletionRetries < 2
        ) {
          auditCompletionRetries++
          yield {
            toolName: 'add_message',
            input: {
              role: 'user',
              content:
                '<system>Audit completion was rejected: no successful write_audit_findings result with a structuralReceipt is present. Finish the assigned source/test verification, call write_audit_findings with the exact sessionSlug, shardId, snapshotId, files, subsystem/feature coverage, and domains, then return its compact receipt and call task_completed in the same response.</system>',
            },
            includeToolCall: false,
          }
          continue
        }
        // Same harvest on the ordinary exit: a text-only answer, or an output
        // that only records a step error, must still reach the parent as
        // structured output with a usable summary.
        const completedOutput = stepResult.agentState?.output
        // Retries are exhausted with no structuralReceipt in history: the
        // exiting set_output must carry an explicit unresolved marker so the
        // shard is never silently accepted — the text-only harvest must not
        // stand in as confirmation of the audit write.
        const auditReceiptMissingOnExit = auditRequested && observedAuditScope !== auditScope
        const auditReceiptMissingUnresolvedMarker = [
          `No write_audit_findings structuralReceipt for snapshotId ${expectedSnapshotId} after ${auditCompletionRetries + 1} attempts (audit completion rejected twice)`,
        ]
        if (needsHarvestedAnswer(completedOutput)) {
          const harvestedText = harvestedAnswerText(
            stepResult.agentState?.messageHistory,
          )
          const recordedError = recordedOutputError(completedOutput)
          yield {
            toolName: 'set_output',
            input: {
              summary: harvestedSummary(harvestedText, false),
              ...(preRead ? { preRead } : {}),
              harvestedFromFallback: true,
              // Same answerless marker on the ordinary exit: an agent that
              // finished without producing any answer text is a retryable
              // partial for the parent, not a completed run.
              ...(harvestedText ? {} : { noHarvestedAnswer: true }),
              ...(recordedError ? { error: recordedError } : {}),
              ...(auditReceiptMissingOnExit
                ? {
                    unresolved: [
                      ...auditReceiptMissingUnresolvedMarker,
                      ...(recordedError ? [recordedError] : []),
                    ],
                  }
                : {}),
            },
            includeToolCall: false,
          }
        } else if (auditReceiptMissingOnExit || preRead) {
          // An explicit set_output exists but confirms no audit shard: upgrade
          // it to unresolved output so the parent sees the missing receipt
          // instead of a plain accepted summary.
          const unresolvedList = [
            ...auditReceiptMissingUnresolvedMarker,
            ...(recordedOutputError(completedOutput)
              ? [recordedOutputError(completedOutput)]
              : []),
          ]
          yield {
            toolName: 'set_output',
            input: {
              ...(completedOutput as Record<string, unknown>),
              ...(auditReceiptMissingOnExit
                ? { unresolved: unresolvedList }
                : {}),
              ...(preRead ? { preRead } : {}),
            },
            includeToolCall: false,
          }
        }
        break
      }
    },
  }
}

const definition: SecretAgentDefinition = {
  ...createGeneralAgent({ model: 'opus' }),
  id: 'general-agent',
}

export default definition
