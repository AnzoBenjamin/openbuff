import { publisher } from '../constants'
import { retrievalOutputSchema } from './retrieval-receipt'

import type { SecretAgentDefinition } from '../types/secret-agent-definition'
import type {
  RetrievalFile,
  RetrievalObservation,
  RetrievalReceipt,
  RetrievalStatus,
} from './retrieval-receipt'

export const createFilePicker = (): Omit<SecretAgentDefinition, 'id'> => ({
  displayName: 'Fletcher the File Fetcher',
  publisher,
  reasoningOptions: { enabled: false, effort: 'low', exclude: false },
  spawnerPrompt:
    'Finds up to 8 relevant project files with short labels. This is discovery, not source verification. Check retrieval status and omissions; omit directories unless you know the scope.',
  inputSchema: {
    prompt: {
      type: 'string',
      description: 'A description of the files and related context to find.',
    },
    params: {
      type: 'object',
      properties: {
        directories: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional project-relative directories (up to 8). Rejects absolute paths, traversal and globs. Omit for project-wide discovery.',
        },
      },
      required: [],
    },
  },
  outputMode: 'structured_output',
  outputSchema: retrievalOutputSchema,
  includeMessageHistory: false,
  toolNames: ['spawn_agents', 'set_output'],
  spawnableAgents: ['file-lister'],
  handleSteps: function* ({ prompt, params }) {
    const record = (value: unknown) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined
    const isPath = (value: unknown): value is string =>
      typeof value === 'string' &&
      !/[\\\0]/.test(value) &&
      !/^[A-Za-z]:/.test(value) &&
      value.split('/').every((part) => part && part !== '.' && part !== '..')
    const raw = Array.isArray(params?.directories) ? params.directories : []
    const scope = [
      ...new Set(
        raw
          .map((value) =>
            typeof value === 'string'
              ? value
                  .replace(/\\/g, '/')
                  .replace(/^\.\//, '')
                  .replace(/\/+$/, '')
              : '',
          )
          .filter((path) => isPath(path) && !/[?*{}[\]]/.test(path)),
      ),
    ].slice(0, 8)
    const inScope = (path: string) =>
      raw.length === 0 || scope.some((dir) => path.startsWith(`${dir}/`))
    const { toolResult } = yield {
      toolName: 'spawn_agents',
      input: {
        agents: [
          {
            agent_type: 'file-lister',
            prompt: prompt ?? '',
            params: params ?? {},
          },
        ],
      },
    }
    const part = toolResult?.find((part) => part.type === 'json')
    const rawJoined = part?.type === 'json' ? part.value : undefined
    const joined = Array.isArray(rawJoined)
      ? rawJoined
      : rawJoined
        ? [rawJoined]
        : []
    const member = joined.length === 1 ? record(joined[0]) : undefined
    const childReceipt = record(member?.agentReceipt)
    const runOutcome = record(childReceipt?.runOutcome)
    const pickString = (value: unknown) =>
      typeof value === 'string' ? value.slice(0, 256) : undefined
    const child: RetrievalReceipt['child'] = childReceipt
      ? {
          ...(pickString(childReceipt.receiptId)
            ? { receiptId: pickString(childReceipt.receiptId) }
            : {}),
          ...(pickString(childReceipt.status)
            ? { status: pickString(childReceipt.status) }
            : {}),
          ...(pickString(childReceipt.outcome)
            ? { outcome: pickString(childReceipt.outcome) }
            : {}),
          ...(pickString(runOutcome?.termination)
            ? { termination: pickString(runOutcome?.termination) }
            : {}),
          ...(pickString(record(runOutcome?.cause)?.code)
            ? { reason: pickString(record(runOutcome?.cause)?.code) }
            : {}),
        }
      : undefined
    const value = childReceipt?.output ?? member?.value
    const wrapper = record(value)
    const payload = wrapper?.type === 'structuredOutput' ? wrapper.value : value
    const typed = record(payload)
    const receipt = record(typed?.retrieval)
    const statuses = [
      'complete',
      'empty',
      'partial',
      'stale',
      'unavailable',
      'cancelled',
      'failed',
    ]
    const emit = (
      status: RetrievalStatus,
      files: RetrievalFile[],
      observations: RetrievalObservation[],
      candidateCount = files.length,
    ) => {
      const retrieval: RetrievalReceipt = {
        kind: 'file_retrieval_receipt',
        version: 1,
        pathBasis: 'project-relative',
        scope,
        status,
        candidateCount,
        omittedCount: candidateCount - files.length,
        observations,
        ...(child ? { child } : {}),
      }
      // The current spawn runtime also searches nested status fields. Publish
      // this explicit projection so an index failure cannot masquerade as a
      // picker failure when the admitted live inventory is complete.
      const joinedStatus =
        status === 'complete' || status === 'empty'
          ? 'completed'
          : status === 'cancelled' || status === 'failed'
            ? status
            : 'partial'
      return {
        toolName: 'set_output' as const,
        input: { status: joinedStatus, files, retrieval },
      }
    }
    const childStatus = (status: RetrievalStatus, reason: string) =>
      emit(status, [], [{ source: 'child', status, reasons: [reason] }])
    if (child?.status === 'cancelled' || child?.termination === 'cancelled') {
      yield childStatus('cancelled', 'child_cancelled')
      return
    }
    if (
      child?.status === 'failed' ||
      child?.status === 'blocked' ||
      child?.outcome === 'crashed' ||
      child?.outcome === 'schema_invalid' ||
      (child?.termination &&
        !['completed', 'step_exhausted', 'budget_exhausted'].includes(
          child.termination,
        )) ||
      wrapper?.type === 'error' ||
      typeof record(member?.value)?.errorMessage === 'string' ||
      typeof member?.errorMessage === 'string'
    ) {
      yield childStatus('failed', 'child_failed')
      return
    }
    if (
      child?.outcome === 'truncated' ||
      child?.termination === 'step_exhausted' ||
      child?.termination === 'budget_exhausted'
    ) {
      yield childStatus('partial', 'child_truncated')
      return
    }
    if (child?.outcome === 'missing_output' || !member) {
      yield childStatus('unavailable', 'missing_child_output')
      return
    }

    if (typed && 'retrieval' in typed) {
      // A malformed receipt must not be silently downgraded into legacy paths.
      const files: RetrievalFile[] = []
      const observations: RetrievalObservation[] = []
      const seen = new Set<string>()
      const count = receipt?.candidateCount
      const omitted = receipt?.omittedCount
      let valid =
        receipt?.kind === 'file_retrieval_receipt' &&
        receipt.version === 1 &&
        receipt.pathBasis === 'project-relative' &&
        typeof receipt.status === 'string' &&
        statuses.includes(receipt.status) &&
        Array.isArray(receipt.scope) &&
        receipt.scope.length === scope.length &&
        receipt.scope.every((path, index) => path === scope[index]) &&
        typeof count === 'number' &&
        Number.isSafeInteger(count) &&
        typeof omitted === 'number' &&
        Number.isSafeInteger(omitted) &&
        omitted >= 0 &&
        Array.isArray(typed.files) &&
        typed.files.length <= 8 &&
        count === typed.files.length + omitted &&
        Array.isArray(receipt.observations) &&
        receipt.observations.length <= 15
      if (valid && receipt) {
        for (const item of typed.files as unknown[]) {
          const file = record(item)
          const path = file?.path
          if (
            !isPath(path) ||
            !inScope(path) ||
            seen.has(path) ||
            typeof file?.summary !== 'string' ||
            (file.basis !== 'live' &&
              file.basis !== 'cached' &&
              file.basis !== 'index_verified')
          ) {
            valid = false
            break
          }
          seen.add(path)
          files.push({
            path,
            summary: file.summary.slice(0, 256),
            basis: file.basis,
          })
        }
        for (const item of receipt.observations as unknown[]) {
          const obs = record(item)
          if (
            !obs ||
            typeof obs.source !== 'string' ||
            !['index', 'live', 'cached', 'verification', 'scope'].includes(
              obs.source,
            ) ||
            typeof obs.status !== 'string' ||
            (!statuses.includes(obs.status) && obs.status !== 'unknown') ||
            (obs.scope !== undefined &&
              obs.scope !== '.' &&
              !scope.includes(obs.scope as string)) ||
            (obs.reasons !== undefined &&
              (!Array.isArray(obs.reasons) ||
                !obs.reasons.every((reason) => typeof reason === 'string')))
          ) {
            valid = false
            break
          }
          observations.push({
            source: obs.source as RetrievalObservation['source'],
            status: obs.status as RetrievalObservation['status'],
            ...(typeof obs.scope === 'string' ? { scope: obs.scope } : {}),
            ...(typeof obs.snapshotId === 'string'
              ? { snapshotId: obs.snapshotId.slice(0, 256) }
              : {}),
            ...(Array.isArray(obs.reasons)
              ? {
                  reasons: obs.reasons
                    .slice(0, 24)
                    .map((reason) => reason.slice(0, 80)),
                }
              : {}),
          })
        }
      }
      const status = receipt?.status as RetrievalStatus
      if (
        !valid ||
        (status === 'complete' && (!files.length || omitted !== 0)) ||
        (['empty', 'failed', 'unavailable'].includes(status) && count !== 0) ||
        (['empty', 'complete'].includes(status) &&
          (!(scope.length ? scope : ['.']).every((dir) =>
            observations.some(
              (obs) =>
                obs.source === 'live' &&
                obs.scope === dir &&
                obs.status === 'complete',
            ),
          ) ||
            files.some((file) => file.basis !== 'live')))
      ) {
        yield childStatus('failed', 'invalid_retrieval_receipt')
        return
      }
      // A downlevel transport may carry typed data without a joined success
      // receipt. Retain the hints, but do not upgrade unknown execution.
      const confirmed =
        child?.status === 'completed' &&
        child?.outcome === 'ok' &&
        (!child.termination || child.termination === 'completed')
      if (!confirmed)
        observations.push({
          source: 'child',
          status: 'unknown',
          reasons: ['unconfirmed_child_completion'],
        })
      yield emit(
        !confirmed && (status === 'complete' || status === 'empty')
          ? 'partial'
          : status,
        files,
        observations,
        count as number,
      )
      return
    }

    // Compatibility for old custom workers. Text is inherently ambiguous: this
    // only returns unverified hints and never asserts completion or clean empty.
    let paths: unknown[] = []
    if (Array.isArray(typed?.files))
      paths = typed.files
        .slice(0, 512)
        .map((item) => record(item)?.path ?? item)
    else {
      let text = typeof payload === 'string' ? payload : ''
      if (wrapper?.type === 'lastMessage' || wrapper?.type === 'allMessages') {
        const messages = Array.isArray(wrapper.value) ? wrapper.value : []
        for (let i = messages.length - 1; i >= 0; i--) {
          const message = record(messages[i])
          if (message?.role !== 'assistant' || !Array.isArray(message.content))
            continue
          text = message.content
            .filter((item) => record(item)?.type === 'text')
            .map((item) => record(item)?.text)
            .join('')
          if (text) break
        }
      } else if (!text && typed) {
        text =
          ([
            typed.message,
            typed.text,
            typed.content,
            typed.output,
            typed.response,
          ].find((item) => typeof item === 'string') as string) ?? ''
      }
      // A cut line cannot become a manufactured path.
      const prefix =
        text.length > 32_000
          ? text.slice(0, text.lastIndexOf('\n', 32_000) + 1)
          : text
      paths = prefix
        .split(/\r?\n/)
        .slice(0, 512)
        .map((line) => {
          let path = line
            .trim()
            .replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, '')
            .trim()
          if (
            path.startsWith('```') ||
            /^(?:files?|paths?|results?|relevant files)\s*:?$/i.test(path) ||
            /^(?:here(?:'s| are)|error)\b/i.test(path)
          )
            return undefined
          const quoted = /^([`'"])([\s\S]+)\1$/.exec(path)
          if (quoted) path = quoted[2]
          else if (!path.includes('/') && /\s/.test(path)) return undefined
          return path.replace(/^\.\//, '')
        })
    }
    const unique = [
      ...new Set(
        paths.filter((path): path is string => isPath(path) && inScope(path)),
      ),
    ].slice(0, 512)
    const keywords = [
      ...new Set(
        (prompt ?? '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [],
      ),
    ].slice(0, 64)
    const files = unique
      .map((path) => ({
        path,
        score: keywords.filter((kw) => path.toLowerCase().includes(kw)).length,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 8)
      .map(({ path }): RetrievalFile => ({
        path,
        summary: path.split('/').at(-1)!,
        basis: 'legacy',
      }))
    yield emit(
      files.length ? 'partial' : 'unavailable',
      files,
      [{ source: 'legacy', status: 'unknown', reasons: ['unverified_paths'] }],
      unique.length,
    )
  },
})

// Retain the previous named helper for embedders.
export function extractErrorMessage(agentOutput: unknown): string | null {
  if (!agentOutput || typeof agentOutput !== 'object') return null
  const output = agentOutput as Record<string, unknown>
  const message = output.message ?? output.value
  return output.type === 'error' && typeof message === 'string' ? message : null
}

const definition: SecretAgentDefinition = {
  id: 'file-picker',
  ...createFilePicker(),
}
export default definition
