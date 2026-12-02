import { publisher } from '../constants'
import { retrievalOutputSchema } from './retrieval-receipt'

import type { SecretAgentDefinition } from '../types/secret-agent-definition'
import type {
  PathBasis,
  RetrievalObservation,
  RetrievalReceipt,
  RetrievalStatus,
} from './retrieval-receipt'

export const createFileLister = (): Omit<SecretAgentDefinition, 'id'> => ({
  displayName: 'Liszt the File Lister',
  publisher,
  spawnerPrompt:
    'Internal file-picker worker. Finds up to 8 relevant files. Omit directories for project-wide discovery.',
  inputSchema: {
    prompt: { type: 'string', description: 'A coding task to complete' },
    params: {
      type: 'object',
      properties: {
        directories: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Project-relative directories, without traversal or glob syntax. At most 8 valid directories are used; omissions are reported.',
        },
      },
      required: [],
    },
  },
  outputMode: 'structured_output',
  outputSchema: retrievalOutputSchema,
  includeMessageHistory: false,
  toolNames: ['query_index', 'read_subtree'],
  programmaticToolNames: ['set_output'],
  spawnableAgents: [],

  handleSteps: function* ({ prompt, params }) {
    // Generators are serialized; every runtime helper must live in this body.
    const record = (value: unknown) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined
    const isPath = (value: unknown): value is string =>
      typeof value === 'string' &&
      !/[\\\0]/.test(value) &&
      !/^[A-Za-z]:/.test(value) &&
      value.split('/').every((part) => part && part !== '.' && part !== '..')
    const within = (path: string, scope: string) =>
      scope === '.' || path === scope || path.startsWith(`${scope}/`)
    const raw = Array.isArray(params?.directories) ? params.directories : []
    const requested = raw.map((value) =>
      typeof value === 'string'
        ? value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
        : '',
    )
    const valid = [
      ...new Set(
        requested.filter((path) => isPath(path) && !/[?*{}[\]]/.test(path)),
      ),
    ]
    const scope = valid.slice(0, 8)
    const observations: RetrievalObservation[] = []
    const scopeReasons = [
      ...(requested.some((path) => !isPath(path) || /[?*{}[\]]/.test(path))
        ? ['invalid_directory']
        : []),
      ...(valid.length > scope.length ? ['directory_limit'] : []),
    ]
    if (scopeReasons.length)
      observations.push({
        source: 'scope',
        status: 'partial',
        reasons: scopeReasons,
      })
    const candidates = new Map<string, PathBasis>()
    const emit = (status: RetrievalStatus) => {
      const keywords = [
        ...new Set(
          (prompt ?? '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [],
        ),
      ].slice(0, 64)
      const ranked = [...candidates]
        .map(([path, basis]) => ({
          path,
          basis,
          score: keywords.filter((keyword) =>
            path.toLowerCase().includes(keyword),
          ).length,
        }))
        .sort((a, b) => b.score - a.score)
      const files = ranked
        .slice(0, 8)
        .map(({ path, basis }) => ({
          path,
          basis,
          summary: path.split('/').at(-1)!,
        }))
      const omittedCount = candidates.size - files.length
      const retrieval: RetrievalReceipt = {
        kind: 'file_retrieval_receipt',
        version: 1,
        pathBasis: 'project-relative',
        status:
          (omittedCount || scopeReasons.length) &&
          (status === 'complete' || status === 'empty')
            ? 'partial'
            : status,
        scope,
        candidateCount: candidates.size,
        omittedCount,
        observations,
      }
      // The embedding spawn runtime recursively interprets nested `status`
      // fields. Set the worker-level completion explicitly; a reported index
      // failure is not a worker crash, and the retrieval status remains separate.
      return {
        toolName: 'set_output' as const,
        input: { status: 'completed', files, retrieval },
      }
    }
    if (raw.length && !scope.length) {
      yield emit('failed')
      return
    }

    const indexPaths = new Set<string>()
    if (prompt?.trim()) {
      const { toolResult } = yield {
        toolName: 'query_index',
        input: {
          query: prompt,
          limit: 24,
          ...(scope.length ? { pathPrefixes: scope } : {}),
        },
      }
      const part = toolResult?.find((part) => part.type === 'json')
      const value = record(part?.type === 'json' ? part.value : undefined)
      const indexState = record(value?.status)
      const state = indexState?.state
      const errorCode = record(value?.error)?.code
      let status: RetrievalObservation['status'] = 'unavailable'
      const reasons: string[] = []
      if (
        value?.kind === 'query_index_result' &&
        value.schemaVersion === 1 &&
        Array.isArray(value.results)
      ) {
        if (state === 'failed') status = 'failed'
        else if (state === 'disabled' || state === 'building')
          status = 'unavailable'
        else {
          status =
            state === 'stale' || indexState?.stale === true
              ? 'stale'
              : state === 'degraded' ||
                  record(indexState?.coverage)?.truncated === true ||
                  record(record(indexState?.coverage)?.parser)?.truncated ===
                    true
                ? 'partial'
                : !value.results.length
                  ? 'empty'
                  : state === 'ready'
                    ? 'complete'
                    : 'unknown'
          const add = (path: unknown) => {
            if (
              !isPath(path) ||
              (scope.length && !scope.some((dir) => within(path, dir))) ||
              indexPaths.has(path)
            )
              return
            if (indexPaths.size < 24) indexPaths.add(path)
            else if (!reasons.includes('index_candidate_limit'))
              reasons.push('index_candidate_limit')
          }
          for (const match of value.results.slice(0, 24)) {
            const row = record(match)
            add(row?.path)
            if (Array.isArray(row?.relatedFiles)) {
              for (const related of row.relatedFiles.slice(0, 24))
                add(record(related)?.path)
              if (
                row.relatedFiles.length > 24 &&
                !reasons.includes('index_candidate_limit')
              )
                reasons.push('index_candidate_limit')
            }
          }
          if (
            value.results.length >= 24 &&
            !reasons.includes('index_candidate_limit')
          )
            reasons.push('index_candidate_limit')
        }
      } else if (errorCode === 'cancelled') status = 'cancelled'
      else if (errorCode && errorCode !== 'unsupported') status = 'failed'
      const snapshotId = record(value?.snapshot)?.snapshotId
      observations.push({
        source: 'index',
        status,
        ...(typeof snapshotId === 'string'
          ? { snapshotId: snapshotId.slice(0, 256) }
          : {}),
        ...(reasons.length ? { reasons } : {}),
      })
      if (status === 'cancelled') {
        yield emit('cancelled')
        return
      }
    }

    const readRows = (result: unknown) => {
      const part = Array.isArray(result)
        ? result.find((item) => record(item)?.type === 'json')
        : undefined
      const value = record(part)?.value
      const rows = new Map<string, Record<string, unknown>>()
      if (Array.isArray(value))
        for (const item of value) {
          const row = record(item)
          if (row && typeof row.path === 'string') rows.set(row.path, row)
        }
      return { rows, error: record(record(value)?.error)?.code }
    }
    const readInventory = (
      row: Record<string, unknown> | undefined,
      root: string,
      mode: 'stat' | 'paths',
    ) => {
      const inventory = record(row?.inventory)
      return inventory?.kind === 'read_subtree_inventory' &&
        inventory.version === 1 &&
        inventory.mode === mode &&
        inventory.pathBasis === 'project-relative' &&
        inventory.rootPath === root &&
        (inventory.provenance === 'live' ||
          inventory.provenance === 'cached') &&
        (inventory.status === 'complete' ||
          inventory.status === 'partial' ||
          inventory.status === 'stale') &&
        Array.isArray(inventory.filePaths) &&
        inventory.filePaths.length <= 5000 &&
        Array.isArray(inventory.omissions)
        ? inventory
        : undefined
    }
    if (indexPaths.size) {
      const { toolResult } = yield {
        toolName: 'read_subtree',
        input: { mode: 'stat', paths: [...indexPaths], maxTokens: 4000 },
      }
      const { rows, error } = readRows(toolResult)
      const reasons = new Set<string>()
      for (const path of indexPaths) {
        const row = rows.get(path)
        const inventory = readInventory(row, path, 'stat')
        if (
          row?.type === 'file' &&
          inventory?.provenance === 'live' &&
          inventory.status === 'complete' &&
          (inventory.filePaths as unknown[]).length === 1 &&
          (inventory.filePaths as unknown[])[0] === path &&
          !(inventory.omissions as unknown[]).length
        ) {
          candidates.set(path, 'index_verified')
        } else {
          const code = record(row?.error)?.code ?? error
          reasons.add(
            typeof code === 'string'
              ? code
              : row?.type === 'directory'
                ? 'not_a_file'
                : 'unverified_path',
          )
        }
      }
      observations.push({
        source: 'verification',
        status: reasons.has('cancelled')
          ? 'cancelled'
          : reasons.size
            ? 'partial'
            : 'complete',
        ...(reasons.size ? { reasons: [...reasons] } : {}),
      })
      if (reasons.has('cancelled')) {
        yield emit('cancelled')
        return
      }
    }

    // A bounded index shortlist is not a full inventory. Avoid rewalking its
    // covered scopes; scan only when there are no surviving paths in a scope.
    const walkScopes = (scope.length ? scope : ['.']).filter(
      (dir) => ![...candidates.keys()].some((path) => within(path, dir)),
    )
    const usedIndexShortlist = candidates.size > 0
    const liveStatuses: RetrievalStatus[] = []
    if (walkScopes.length) {
      const { toolResult } = yield {
        toolName: 'read_subtree',
        input: { mode: 'paths', paths: walkScopes, maxTokens: 8000 },
      }
      const { rows, error } = readRows(toolResult)
      for (const dir of walkScopes) {
        const row = rows.get(dir)
        const inventory = readInventory(row, dir, 'paths')
        let status: RetrievalStatus
        let source: 'live' | 'cached' = 'live'
        const reasons = new Set<string>()
        if (row?.type === 'directory' && inventory) {
          source = inventory.provenance === 'cached' ? 'cached' : 'live'
          for (const reason of (inventory.omissions as unknown[]).slice(0, 8))
            if (typeof reason === 'string') reasons.add(reason.slice(0, 80))
          if (
            Array.isArray(row.errors) &&
            row.errors.some(
              (err) => record(record(err)?.error)?.code === 'cancelled',
            )
          )
            reasons.add('cancelled')
          for (const path of inventory.filePaths as unknown[]) {
            if (!isPath(path) || path === dir || !within(path, dir))
              reasons.add('invalid_inventory_path')
            else if (!candidates.has(path) || candidates.get(path) === 'cached')
              candidates.set(path, source)
          }
          status = reasons.has('cancelled')
            ? 'cancelled'
            : source === 'cached' || inventory.status === 'stale'
              ? 'stale'
              : reasons.size || inventory.status === 'partial'
                ? 'partial'
                : 'complete'
        } else {
          const code = record(row?.error)?.code ?? error
          status =
            code === 'cancelled'
              ? 'cancelled'
              : code === 'unsupported' || (!row?.error && row?.type !== 'file')
                ? 'unavailable'
                : 'failed'
          reasons.add(
            typeof code === 'string'
              ? code
              : row?.type === 'file'
                ? 'not_a_directory'
                : 'missing_canonical_inventory',
          )
        }
        liveStatuses.push(status)
        observations.push({
          source,
          scope: dir,
          status,
          ...(reasons.size ? { reasons: [...reasons] } : {}),
        })
      }
    }
    const status = liveStatuses.includes('cancelled')
      ? 'cancelled'
      : usedIndexShortlist
        ? 'partial'
        : liveStatuses.every((status) => status === 'complete')
          ? candidates.size
            ? 'complete'
            : 'empty'
          : liveStatuses.every((status) => status === 'stale')
            ? 'stale'
            : liveStatuses.every((status) => status === 'unavailable')
              ? 'unavailable'
              : liveStatuses.every((status) => status === 'failed')
                ? 'failed'
                : 'partial'
    yield emit(status)
  },
})

const definition: SecretAgentDefinition = {
  id: 'file-lister',
  ...createFileLister(),
}
export default definition
