import path from 'node:path'
import { access, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import {
  getLanguageToolSpecs,
  type SupportedLanguageId,
} from '@codebuff/common/util/language-capabilities'
import { captureTextDocument } from '@codebuff/common/util/byte-text'
import {
  resolveProjectPathForFileSystemRead,
  type HostReadPolicy,
} from '@codebuff/common/util/project-path-containment'
import type { CodebuffFileSystem } from '@codebuff/common/types/filesystem'
import type { CodebuffSpawn } from '@codebuff/common/types/spawn'
import { collectLspRelationships } from '@codebuff/indexer/lsp-worker'
import type { LiveProducerHost } from '@codebuff/indexer/live-producers'
import type { SupportedCodeMapLanguage } from '@codebuff/indexer/producer-registry'
import {
  createLspMultiplexer,
  LspExecutionError,
  LspServerError,
  LspServerUnavailableError,
  type LspChildHandle,
  type LspMultiplexer,
  type LspRequestContext,
  type LspResourceFactory,
} from './lsp-multiplexer'
import { observeNodeChild } from './toolchain-execution'

export type LiveProducerHostOptions = {
  cwd: string
  fs: CodebuffFileSystem
  readPolicy?: HostReadPolicy
  /** Captured host environment used by execution admission, never project tool JSON. */
  environment: Readonly<NodeJS.ProcessEnv>
  spawn: CodebuffSpawn
  resourceFactory: LspResourceFactory
  /** Host scope operation, with its captured deadline, actor and approval policy. */
  executionContext(signal?: AbortSignal): LspRequestContext
}
export type OwnedLiveProducerHost = LiveProducerHost & {
  dispose(): Promise<void>
}

function registryLanguage(
  language: SupportedCodeMapLanguage,
): SupportedLanguageId {
  return language === 'javascript'
    ? 'typescript'
    : language === 'c'
      ? 'cpp'
      : language
}
function inside(root: string, absolute: string): boolean {
  const relative = path.relative(root, absolute)
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  )
}

/** Discovery is advisory only. The native execution host re-admits the actual
 * launch and binds its executable/environment identity before dispatch. Project
 * PATH entries never become an automatic background execution grant.
 */
async function installedBinary(
  command: string,
  root: string,
  environment: Readonly<NodeJS.ProcessEnv>,
): Promise<{ binary?: string; reason?: string }> {
  const candidates = path.isAbsolute(command)
    ? [command]
    : (environment.PATH ?? '')
        .split(path.delimiter)
        .filter((entry) => path.isAbsolute(entry))
        .flatMap((entry) => {
          const suffixes =
            process.platform === 'win32'
              ? (environment.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')
              : ['']
          return suffixes.map((suffix) =>
            path.join(entry, `${command}${suffix}`),
          )
        })
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK)
      const canonical = await realpath(candidate)
      if (inside(root, canonical) || inside(root, path.resolve(candidate))) {
        return {
          reason:
            'project-local-language-server-requires-explicit-host-selection',
        }
      }
      return { binary: canonical }
    } catch {
      /* Continue through the captured search path without executing it. */
    }
  }
  return { reason: 'language-server-not-installed' }
}

/** Uses the same multiplexer, native resource admission and contained document
 * reads as the interactive SDK language-intelligence service. This adapter never
 * invokes the legacy direct LSP worker or grants its own execution approval.
 */
export function createLiveProducerHost(
  options: LiveProducerHostOptions,
): OwnedLiveProducerHost {
  const root = path.resolve(options.cwd)
  const environment = Object.freeze({ ...options.environment })
  let mux: LspMultiplexer | undefined
  let disposed = false
  const versions = new Map<string, number>()
  function multiplexer(): LspMultiplexer {
    if (disposed)
      throw new LspServerError('Live producer host disposed', {
        reason: 'disposed',
      })
    mux ??= createLspMultiplexer({
      resourceFactory: options.resourceFactory,
      spawner: (_spec, admitted): LspChildHandle => {
        const dispatched = admitted.launch.dispatchNow(
          admitted.permit,
          (input, observer) => {
            const child = options.spawn(input.executable, input.argv, {
              cwd: input.cwd,
              env: input.env,
              signal: input.resourceSignal,
              stdio: ['pipe', 'pipe', 'pipe'],
            })
            observeNodeChild(child, observer)
            return child
          },
        )
        if (!dispatched.ok) throw new LspExecutionError(dispatched)
        const child = dispatched.value.handle
        if (!child.stdin || !child.stdout)
          throw new LspServerError('Language server has no stdio pipes', {
            reason: 'spawn-failed',
          })
        return {
          pid: child.pid,
          stdin: child.stdin,
          stdout: child.stdout,
          on: (event, listener) => {
            child.on(event, listener)
          },
          kill: (signal) => {
            child.kill(signal as NodeJS.Signals)
          },
        }
      },
      openFile: async ({ filePath }) => {
        const contained = await resolveProjectPathForFileSystemRead(
          root,
          filePath,
          options.fs,
          options.readPolicy,
        )
        if (!contained || !inside(root, contained.fullPath))
          throw new LspServerError('Producer document outside its project', {
            reason: 'unavailable',
          })
        return captureTextDocument(
          await options.fs.readFile(contained.fullPath),
        ).rawText
      },
    })
    return mux
  }
  async function discover(
    language: SupportedCodeMapLanguage,
    projectRoot: string,
    signal: AbortSignal,
  ) {
    if (disposed || signal.aborted)
      return { available: false, reason: 'producer-host-cancelled' }
    if (path.resolve(projectRoot) !== root)
      return { available: false, reason: 'producer-project-root-mismatch' }
    const spec = getLanguageToolSpecs(registryLanguage(language)).find(
      (item) => item.role === 'languageServer',
    )
    if (!spec || (spec.transport ?? 'stdio') !== 'stdio' || !spec.argv[0])
      return { available: false, reason: 'no-stdio-language-server-spec' }
    const found = await installedBinary(
      spec.argv[0],
      await realpath(root),
      environment,
    )
    return {
      available: Boolean(found.binary),
      producerId: `lsp:${language}`,
      ...(found.reason ? { reason: found.reason } : {}),
    }
  }
  return {
    discover,
    async run(request) {
      const started = performance.now()
      try {
        const checkSignal = request.signal ?? new AbortController().signal
        const available = await discover(
          request.language,
          request.projectRoot,
          checkSignal,
        )
        if (!available.available)
          return {
            status: 'unavailable',
            language: request.language,
            edges: [],
            durationMs: performance.now() - started,
            reason: available.reason,
          }
        const context = options.executionContext(request.signal)
        const signal =
          context.signal && request.signal
            ? AbortSignal.any([context.signal, request.signal])
            : (context.signal ?? request.signal)
        const execution = { execution: context.execution, signal }
        const service = multiplexer()
        for (const relative of request.closedPaths ?? []) {
          const absolute = path.resolve(root, relative)
          if (!inside(root, absolute) || !versions.has(absolute)) continue
          await service.syncFile(
            {
              filePath: absolute,
              version: versions.get(absolute)!,
              text: '',
              close: true,
            },
            execution,
          )
          versions.delete(absolute)
        }
        // Synchronize exact current disk bytes before a warm server can answer.
        // The outer controller checks this output against its native generation.
        for (const relative of request.relativePaths) {
          const absolute = path.resolve(root, relative)
          if (!inside(root, absolute))
            throw Error('Producer document outside its project')
          const contained = await resolveProjectPathForFileSystemRead(
            root,
            absolute,
            options.fs,
            options.readPolicy,
          )
          if (!contained || !inside(root, contained.fullPath))
            throw Error('Producer document read refused')
          const text = captureTextDocument(
            await options.fs.readFile(contained.fullPath),
          ).rawText
          const version = (versions.get(absolute) ?? 0) + 1
          versions.set(absolute, version)
          // syncFile acquires the server through native admission and sends
          // didOpen/didChange through its resource-use gate before any query.
          await service.syncFile(
            { filePath: absolute, version, text },
            execution,
          )
        }
        return await collectLspRelationships(
          { ...request, signal },
          {
            documentSymbols: (relativePath) =>
              service.documentSymbol(
                { filePath: path.resolve(root, relativePath) },
                execution,
              ),
            definition: (relativePath, position) =>
              service.definition(
                { filePath: path.resolve(root, relativePath), position },
                execution,
              ),
            references: (relativePath, position) =>
              service.references(
                { filePath: path.resolve(root, relativePath), position },
                execution,
              ),
          },
        )
      } catch (error) {
        const status = request.signal?.aborted
          ? 'aborted'
          : error instanceof LspExecutionError
            ? 'refused'
            : error instanceof LspServerUnavailableError
              ? 'unavailable'
              : error instanceof LspServerError && error.reason === 'timeout'
                ? 'timeout'
                : 'failed'
        return {
          status,
          language: request.language,
          edges: [],
          durationMs: performance.now() - started,
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    },
    async dispose() {
      if (disposed) return
      disposed = true
      versions.clear()
      await mux?.dispose()
    },
  }
}
