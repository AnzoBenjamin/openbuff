import { spawn as nodeSpawn } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { raceAbort } from '../tools/concurrency'
import { createConfiguredDirectHostExecution } from './direct-host-execution'
import { MAX_SYNC_FILE_BYTES } from './language-intelligence'
import {
  createLspMultiplexer, LspExecutionError, LspServerError,
  type LspEditorRequest,
} from './lsp-multiplexer'
import { convertSemanticPosition } from './semantic-workspace-text'
import { observeNodeChild } from './toolchain-execution'

export type EditorLanguageRequest = {
  path: string
  text: string
  version: number
  action: LspEditorRequest['action']
  newName?: string
  /** Complete retained buffers, captured by the caller before a refactor. */
  documents?: { path: string; text: string; version: number }[]
  /** Zero-based UTF-16 coordinates, including for UTF-8 language servers. */
  line?: number
  character?: number
}
export type {
  LspEditorWorkspaceEdit as EditorLanguageWorkspaceEdit,
  LspEditorCompletion as EditorLanguageCompletion,
  LspEditorDiagnostic as EditorLanguageDiagnostic,
  LspEditorDiagnostics as EditorLanguageDiagnostics,
  LspEditorCodeAction as EditorLanguageCodeAction,
} from './lsp-multiplexer'
export type EditorLanguageReply = { version: number; result?: unknown; unavailable?: string }
export type EditorLanguageService = {
  request(input: EditorLanguageRequest, signal?: AbortSignal): Promise<EditorLanguageReply>
  dispose(): Promise<void>
}
export type EditorLanguageMultiplexer = {
  editorRequest(input: LspEditorRequest, signal?: AbortSignal): Promise<unknown>
  dispose(): Promise<void>
}
export type EditorLanguageServiceOptions = {
  cwd: string
  /** Reserved for the owning editor's state; document text is never persisted. */
  stateDir: string
  /** Owned factory seam; invoked lazily, once. Production uses admitted host execution. */
  createBackend?: (signal?: AbortSignal) => Promise<EditorLanguageMultiplexer>
}

const actions = new Set(['symbols', 'definition', 'references', 'hover', 'completion', 'format', 'diagnostics', 'rename', 'codeActions'])
const positioned = new Set(['definition', 'references', 'hover', 'completion', 'rename', 'codeActions'])
const MAX_DOCUMENTS = 64
const MAX_PENDING = 64

function within(root: string, file: string): boolean {
  const relative = path.relative(root, file)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

// Resolve existing ancestors too: a new unsaved file under an escaping symlink
// must not acquire an outside-workspace server. This only reads path metadata.
async function canonical(file: string): Promise<string> {
  try { return await realpath(file) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const parent = path.dirname(file)
    if (parent === file) throw error
    return path.join(await canonical(parent), path.basename(file))
  }
}

function adapter(factory: (signal?: AbortSignal) => Promise<EditorLanguageMultiplexer>, root: string, owned?: EditorLanguageMultiplexer): EditorLanguageService {
  root = path.resolve(root)
  const documents = new Map<string, { version: number; text: string }>()
  const lifetime = new AbortController()
  let backend: Promise<EditorLanguageMultiplexer> | undefined = owned ? Promise.resolve(owned) : undefined
  let closing: Promise<void> | undefined
  let queue: Promise<unknown> = Promise.resolve()
  let pending = 0
  function getBackend() { return backend ??= Promise.resolve().then(() => factory(lifetime.signal)) }
  return {
    async request(input, signal) {
      input = { ...input }
      const unavailable = (reason: string): EditorLanguageReply => ({ version: input.version, unavailable: reason })
      if (lifetime.signal.aborted) return unavailable('disposed')
      if (signal?.aborted) return unavailable('cancelled')
      if (!Number.isSafeInteger(input.version) || input.version < 0) return unavailable('invalid-version')
      if (!actions.has(input.action)) return unavailable('unsupported-action')
      if (input.action === 'rename' && (typeof input.newName !== 'string' || !input.newName.trim() ||
          Buffer.byteLength(input.newName) > 1024 || /[\x00-\x1f\x7f]/.test(input.newName))) return unavailable('invalid-new-name')
      if (typeof input.text !== 'string' || Buffer.byteLength(input.text) > MAX_SYNC_FILE_BYTES)
        return unavailable('document-too-large')
      if (typeof input.path !== 'string' || !input.path || input.path.includes('\0')) return unavailable('invalid-path')
      const filePath = path.resolve(root, input.path)
      if (!within(root, filePath)) return unavailable('outside-workspace')
      let position: LspEditorRequest['position']
      if (positioned.has(input.action)) {
        try {
          position = convertSemanticPosition(input.text, { line: input.line, character: input.character }, 'utf-16', 'utf-16')
        } catch { return unavailable('invalid-position') }
      }
      if (pending >= MAX_PENDING) return unavailable('pending-limit')
      const captures = new Map<string, { version: number; text: string }>([[filePath, { version: input.version, text: input.text }]])
      if (input.documents !== undefined) {
        if (!Array.isArray(input.documents) || input.documents.length > MAX_DOCUMENTS) return unavailable('document-limit')
        for (const target of input.documents) {
          if (!target || typeof target.path !== 'string' || !target.path || target.path.includes('\0')) return unavailable('invalid-path')
          if (!Number.isSafeInteger(target.version) || target.version < 0) return unavailable('invalid-version')
          if (typeof target.text !== 'string' || Buffer.byteLength(target.text) > MAX_SYNC_FILE_BYTES) return unavailable('document-too-large')
          const targetPath = path.resolve(root, target.path)
          if (!within(root, targetPath)) return unavailable('outside-workspace')
          const duplicate = captures.get(targetPath)
          if (duplicate && (duplicate.version !== target.version || duplicate.text !== target.text)) return unavailable('stale-version')
          captures.set(targetPath, { version: target.version, text: target.text })
        }
      }
      if (captures.size > MAX_DOCUMENTS || [...captures.values()].reduce((n, doc) => n + Buffer.byteLength(doc.text), 0) > 8 * MAX_SYNC_FILE_BYTES)
        return unavailable('document-limit')
      let added = 0
      for (const [targetPath, capture] of captures) {
        const previous = documents.get(targetPath)
        if (previous && (capture.version < previous.version || capture.version === previous.version && capture.text !== previous.text)) return unavailable('stale-version')
        if (!previous) added++
      }
      if (documents.size + added > MAX_DOCUMENTS) return unavailable('document-limit')
      // Register the whole capture atomically before any await. A new action
      // invalidates in-flight multi-file proposals, even before its dirty sync.
      for (const [targetPath, capture] of captures) {
        const document = documents.get(targetPath)
        if (document?.version === capture.version) captures.set(targetPath, document)
        else documents.set(targetPath, capture)
      }
      const current = () => [...captures].every(([targetPath, capture]) => documents.get(targetPath) === capture)
      const requestSignal = AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])])
      pending++
      const work = queue.then(async () => {
        if (requestSignal.aborted) return unavailable(lifetime.signal.aborted ? 'disposed' : 'cancelled')
        if (!current()) return unavailable('stale-version')
        const realRoot = await canonical(root)
        const realFiles = await Promise.all([...captures.keys()].map(canonical))
        if (realFiles.some(file => !within(realRoot, file))) return unavailable('outside-workspace')
        if (requestSignal.aborted) return unavailable(lifetime.signal.aborted ? 'disposed' : 'cancelled')
        const service = await raceAbort(getBackend(), requestSignal)
        if (!current()) return unavailable('stale-version')
        const result = await raceAbort(service.editorRequest({
          filePath, version: input.version, text: input.text, action: input.action,
          ...(position ? { position } : {}),
          ...(input.newName !== undefined ? { newName: input.newName } : {}),
          ...(input.documents ? { documents: [...captures].map(([filePath, doc]) => ({ filePath, ...doc })) } : {}),
        }, requestSignal), requestSignal)
        if (!current()) return unavailable('stale-version')
        // Every target must still be the editor-owned version captured by this
        // service. No disk fallback or new-file authority is inferred from LSP.
        const proposals = input.action === 'rename' ? [result] : input.action === 'codeActions' && Array.isArray(result)
          ? result.map(item => item && typeof item === 'object' && 'edit' in item ? item.edit : undefined).filter(Boolean) : []
        const checkedTargets: Array<{ path: string; version: number }> = []
        for (const proposal of proposals) {
          if (!proposal || typeof proposal !== 'object' || !('documents' in proposal) || !Array.isArray(proposal.documents)) return unavailable('invalid-workspace-edit')
          for (const target of proposal.documents) {
            if (!target || typeof target.uri !== 'string') return unavailable('invalid-workspace-edit')
            let targetPath: string
            try { targetPath = fileURLToPath(target.uri) } catch { return unavailable('invalid-path') }
            if (!within(root, targetPath) || !within(realRoot, await canonical(targetPath))) return unavailable('outside-workspace')
            checkedTargets.push({ path: targetPath, version: target.version })
          }
        }
        if (!current() || checkedTargets.some(target => documents.get(target.path)?.version !== target.version)) return unavailable('stale-version')
        return { version: input.version, result }
      })
      // One dirty sync/request at a time: a query cannot read another action's
      // text. A failed or cancelled action never poisons subsequent actions.
      queue = work.catch(() => undefined)
      try { return await raceAbort(work, requestSignal) } catch (error) {
        if (lifetime.signal.aborted) return unavailable('disposed')
        if (signal?.aborted) return unavailable('cancelled')
        if (!current()) return unavailable('stale-version')
        const reason = error && typeof error === 'object' && 'reason' in error ? String(error.reason) : undefined
        return unavailable(reason ?? 'backend-unavailable')
      } finally { pending-- }
    },
    dispose() {
      if (closing) return closing
      lifetime.abort()
      documents.clear()
      closing = (async () => {
        // Join setup even if the initiating action cancelled during admission.
        const service = await backend?.catch(() => undefined)
        await service?.dispose()
      })()
      return closing
    },
  }
}

/** Owns the supplied multiplexer. Intended for hermetic tests and host adapters. */
export function createVersionedEditorLanguageAdapter(
  multiplexer: EditorLanguageMultiplexer,
  root: string,
): EditorLanguageService {
  return adapter(async () => multiplexer, root, multiplexer)
}

/** Explicit human actions only. Construction does no host setup or server startup. */
export function createEditorLanguageService(options: EditorLanguageServiceOptions): EditorLanguageService {
  return adapter(options.createBackend ?? (async signal => {
    const configured = await createConfiguredDirectHostExecution({
      cwd: options.cwd, projectRoot: options.cwd, mode: 'user', signal,
      spawn: (command, args, spawnOptions) => nodeSpawn(command, [...(args ?? [])], spawnOptions ?? {}),
    })
    if (!configured.ok) throw new LspExecutionError(configured)
    const host = configured.value
    const spawn = host.executionContext.spawn
    if (!spawn) {
      await host.close()
      throw new LspServerError('Editor host has no process backend.', { reason: 'unavailable' })
    }
    const multiplexer = createLspMultiplexer({
      resourceFactory: host.lspResources,
      // Root remains owned by this workspace, including for new unsaved files.
      rootResolver: () => path.resolve(options.cwd),
      spawner: (_spec, admitted) => {
        const dispatched = admitted.launch.dispatchNow(admitted.permit, (input, observer) => {
          const child = spawn(input.executable, input.argv, {
            cwd: input.cwd, env: input.env, signal: input.resourceSignal,
            stdio: ['pipe', 'pipe', 'pipe'],
          })
          observeNodeChild(child, observer)
          return child
        })
        if (!dispatched.ok) throw new LspExecutionError(dispatched)
        const child = dispatched.value.handle
        if (!child.stdin || !child.stdout) throw new LspServerError('Editor LSP has no stdio.', { reason: 'spawn-failed' })
        return { pid: child.pid, stdin: child.stdin, stdout: child.stdout,
          on: (event, listener) => { child.on(event, listener) },
          kill: signal => { child.kill(signal as NodeJS.Signals) },
        }
      },
    })
    return {
      editorRequest: (input, signal) => multiplexer.editorRequest!(input, { execution: host.executionContext.execution, signal }),
      async dispose() { try { await multiplexer.dispose() } finally { await host.close() } },
    }
  }), options.cwd)
}
