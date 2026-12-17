/**
 * Language & SCIP Producer Registry (`R1`):
 * - Advertises per-language and per-project capabilities across all 12
 *   `packages/code-map` languages (TS/JS, Rust, Go, Python, Java, C/C++, C#,
 *   Ruby, PHP, Swift, Kotlin, GDScript).
 * - Coordinates TS/JS compiler worker, `rust-analyzer` / `scip-rust`,
 *   `gopls` / `scip-go`, Python LSP / `scip-python`, and generic LSP/SCIP
 *   adapters while enforcing host containment and explicit approval for
 *   project-local binaries.
 * - Debounces incremental updates per project, cancels obsolete generations,
 *   rejects mismatched basis revisions, purges stale precise edges on
 *   dependency closure invalidation, and retains explicit `structural`
 *   coverage when external compilers are unavailable or offline.
 */

import type { IndexEdge } from './types'

export type SupportedCodeMapLanguage =
  | 'typescript'
  | 'javascript'
  | 'rust'
  | 'go'
  | 'python'
  | 'java'
  | 'c'
  | 'cpp'
  | 'csharp'
  | 'ruby'
  | 'php'
  | 'swift'
  | 'kotlin'
  | 'gdscript'

export const ALL_CODE_MAP_LANGUAGES: readonly SupportedCodeMapLanguage[] = [
  'typescript',
  'javascript',
  'rust',
  'go',
  'python',
  'java',
  'c',
  'cpp',
  'csharp',
  'ruby',
  'php',
  'swift',
  'kotlin',
  'gdscript',
]

export interface ProducerDescriptor {
  id: string
  language: SupportedCodeMapLanguage
  lspBinary?: string
  scipBinary?: string
  adapterKind:
    | 'ts-compiler-worker'
    | 'rust-analyzer'
    | 'gopls'
    | 'python-lsp'
    | 'generic-lsp-scip'
    | 'structural-only'
  structuralFallback: true
  supportsDefinitions: boolean
  supportsReferences: boolean
  supportsImplementations: boolean
  supportsTypes: boolean
}

export const DEFAULT_PRODUCER_DESCRIPTORS: Readonly<
  Record<SupportedCodeMapLanguage, ProducerDescriptor>
> = {
  typescript: {
    id: 'producer:typescript',
    language: 'typescript',
    lspBinary: 'typescript-language-server',
    scipBinary: 'scip-typescript',
    adapterKind: 'ts-compiler-worker',
    structuralFallback: true,
    supportsDefinitions: true,
    supportsReferences: true,
    supportsImplementations: true,
    supportsTypes: true,
  },
  javascript: {
    id: 'producer:javascript',
    language: 'javascript',
    lspBinary: 'typescript-language-server',
    scipBinary: 'scip-typescript',
    adapterKind: 'ts-compiler-worker',
    structuralFallback: true,
    supportsDefinitions: true,
    supportsReferences: true,
    supportsImplementations: true,
    supportsTypes: true,
  },
  rust: {
    id: 'producer:rust',
    language: 'rust',
    lspBinary: 'rust-analyzer',
    scipBinary: 'scip-rust',
    adapterKind: 'rust-analyzer',
    structuralFallback: true,
    supportsDefinitions: true,
    supportsReferences: true,
    supportsImplementations: true,
    supportsTypes: true,
  },
  go: {
    id: 'producer:go',
    language: 'go',
    lspBinary: 'gopls',
    scipBinary: 'scip-go',
    adapterKind: 'gopls',
    structuralFallback: true,
    supportsDefinitions: true,
    supportsReferences: true,
    supportsImplementations: true,
    supportsTypes: true,
  },
  python: {
    id: 'producer:python',
    language: 'python',
    lspBinary: 'pyright-langserver',
    scipBinary: 'scip-python',
    adapterKind: 'python-lsp',
    structuralFallback: true,
    supportsDefinitions: true,
    supportsReferences: true,
    supportsImplementations: false,
    supportsTypes: true,
  },
  java: {
    id: 'producer:java',
    language: 'java',
    lspBinary: 'jdtls',
    scipBinary: 'scip-java',
    adapterKind: 'generic-lsp-scip',
    structuralFallback: true,
    supportsDefinitions: true,
    supportsReferences: true,
    supportsImplementations: true,
    supportsTypes: true,
  },
  c: {
    id: 'producer:c',
    language: 'c',
    lspBinary: 'clangd',
    scipBinary: 'scip-clang',
    adapterKind: 'generic-lsp-scip',
    structuralFallback: true,
    supportsDefinitions: true,
    supportsReferences: true,
    supportsImplementations: true,
    supportsTypes: true,
  },
  cpp: {
    id: 'producer:cpp',
    language: 'cpp',
    lspBinary: 'clangd',
    scipBinary: 'scip-clang',
    adapterKind: 'generic-lsp-scip',
    structuralFallback: true,
    supportsDefinitions: true,
    supportsReferences: true,
    supportsImplementations: true,
    supportsTypes: true,
  },
  csharp: {
    id: 'producer:csharp',
    language: 'csharp',
    lspBinary: 'csharp-ls',
    scipBinary: 'scip-dotnet',
    adapterKind: 'generic-lsp-scip',
    structuralFallback: true,
    supportsDefinitions: true,
    supportsReferences: true,
    supportsImplementations: true,
    supportsTypes: true,
  },
  ruby: {
    id: 'producer:ruby',
    language: 'ruby',
    lspBinary: 'ruby-lsp',
    scipBinary: 'scip-ruby',
    adapterKind: 'generic-lsp-scip',
    structuralFallback: true,
    supportsDefinitions: true,
    supportsReferences: true,
    supportsImplementations: false,
    supportsTypes: true,
  },
  php: {
    id: 'producer:php',
    language: 'php',
    lspBinary: 'intelephense',
    adapterKind: 'generic-lsp-scip',
    structuralFallback: true,
    supportsDefinitions: true,
    supportsReferences: true,
    supportsImplementations: true,
    supportsTypes: true,
  },
  swift: {
    id: 'producer:swift',
    language: 'swift',
    lspBinary: 'sourcekit-lsp',
    adapterKind: 'generic-lsp-scip',
    structuralFallback: true,
    supportsDefinitions: true,
    supportsReferences: true,
    supportsImplementations: true,
    supportsTypes: true,
  },
  kotlin: {
    id: 'producer:kotlin',
    language: 'kotlin',
    lspBinary: 'kotlin-language-server',
    adapterKind: 'generic-lsp-scip',
    structuralFallback: true,
    supportsDefinitions: true,
    supportsReferences: true,
    supportsImplementations: true,
    supportsTypes: true,
  },
  gdscript: {
    id: 'producer:gdscript',
    language: 'gdscript',
    adapterKind: 'structural-only',
    structuralFallback: true,
    supportsDefinitions: false,
    supportsReferences: false,
    supportsImplementations: false,
    supportsTypes: false,
  },
}

export interface ProjectProducerCapability {
  language: SupportedCodeMapLanguage
  activeTier: 'precise' | 'structural'
  producerId: string
  reason?: string
}

export interface PreciseBatchSubmission {
  projectRoot: string
  generation: number
  sourceDigest: string
  language: SupportedCodeMapLanguage
  edges: IndexEdge[]
  fromProjectConfiguredTool?: boolean
  hostApproved?: boolean
}

export interface ProducerRegistryOptions {
  installedBinaries?: ReadonlySet<string>
  debounceMs?: number
}

export class ProducerRegistry {
  private readonly installedBinaries: Set<string>
  private readonly projectGenerations = new Map<
    string,
    { generation: number; sourceDigest: string }
  >()
  private readonly activeControllers = new Map<string, AbortController>()
  private readonly preciseEdgesByProjectFile = new Map<string, IndexEdge[]>()
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly debounceMs: number

  constructor(options: ProducerRegistryOptions = {}) {
    this.installedBinaries = new Set(options.installedBinaries ?? [])
    this.debounceMs = Math.max(0, options.debounceMs ?? 50)
  }

  advertiseCapabilities(): ProjectProducerCapability[] {
    return ALL_CODE_MAP_LANGUAGES.map((lang) => {
      const desc = DEFAULT_PRODUCER_DESCRIPTORS[lang]
      const hasLsp = Boolean(
        desc.lspBinary && this.installedBinaries.has(desc.lspBinary),
      )
      const hasScip = Boolean(
        desc.scipBinary && this.installedBinaries.has(desc.scipBinary),
      )
      if (hasLsp || hasScip) {
        return {
          language: lang,
          activeTier: 'precise',
          producerId: desc.id,
        }
      }
      return {
        language: lang,
        activeTier: 'structural',
        producerId: desc.id,
        reason:
          desc.adapterKind === 'structural-only'
            ? 'structural-grammar-primary'
            : 'external-compiler-unavailable-structural-fallback',
      }
    })
  }

  /**
   * Advances a project's source basis, cancelling any in-flight obsolete
   * compiler/SCIP work and purging stale precise edges for `invalidatedPaths`
   * BEFORE replacements can be accepted.
   */
  advanceProjectBasis(params: {
    projectRoot: string
    generation: number
    sourceDigest: string
    invalidatedPaths: string[]
  }): AbortSignal {
    const prevCtrl = this.activeControllers.get(params.projectRoot)
    if (prevCtrl) {
      prevCtrl.abort(new Error('Superseded by newer source generation'))
    }
    const existingTimer = this.debounceTimers.get(params.projectRoot)
    if (existingTimer) {
      clearTimeout(existingTimer)
      this.debounceTimers.delete(params.projectRoot)
    }

    this.projectGenerations.set(params.projectRoot, {
      generation: params.generation,
      sourceDigest: params.sourceDigest,
    })

    const invalidated = new Set(params.invalidatedPaths)
    for (const [key, edges] of this.preciseEdgesByProjectFile) {
      if (!key.startsWith(`${params.projectRoot}\0`)) continue
      const source = key
        .slice(params.projectRoot.length + 1)
        .replace(/^file:/, '')
      if (
        invalidated.has(source) ||
        edges.some((edge) => invalidated.has(edge.to.replace(/^file:/, '')))
      ) {
        this.preciseEdgesByProjectFile.delete(key)
      }
    }

    const nextCtrl = new AbortController()
    this.activeControllers.set(params.projectRoot, nextCtrl)
    return nextCtrl.signal
  }

  /** Advance retrieval generation only after our own native acknowledgement. */
  acknowledgeProjectGeneration(
    projectRoot: string,
    next: { generation: number; sourceDigest: string },
  ): void {
    const current = this.projectGenerations.get(projectRoot)
    if (
      !current ||
      current.sourceDigest !== next.sourceDigest ||
      next.generation <= current.generation
    ) {
      throw Error(
        'Precise publication acknowledgement does not extend the active source basis',
      )
    }
    this.projectGenerations.set(projectRoot, { ...next })
  }

  /**
   * Schedules debounced incremental producer execution per project, cancelling
   * superseded timers when rapid edits arrive.
   */
  scheduleDebouncedUpdate(
    projectRoot: string,
    task: (signal: AbortSignal) => void | Promise<void>,
  ): void {
    const existing = this.debounceTimers.get(projectRoot)
    if (existing) clearTimeout(existing)
    const ctrl =
      this.activeControllers.get(projectRoot) ?? new AbortController()
    this.activeControllers.set(projectRoot, ctrl)
    const timer = setTimeout(() => {
      this.debounceTimers.delete(projectRoot)
      if (!ctrl.signal.aborted) {
        void task(ctrl.signal)
      }
    }, this.debounceMs)
    this.debounceTimers.set(projectRoot, timer)
  }

  /**
   * Validates host containment/approval and generation basis before adopting
   * precise compiler/SCIP edges.
   */
  adoptPreciseEdges(submission: PreciseBatchSubmission): {
    accepted: boolean
    reason?: string
    adoptedCount: number
  } {
    if (submission.fromProjectConfiguredTool && submission.hostApproved !== true) {
      return {
        accepted: false,
        reason: 'project-configured-tool-requires-host-approval',
        adoptedCount: 0,
      }
    }
    const current = this.projectGenerations.get(submission.projectRoot)
    if (
      !current ||
      current.generation !== submission.generation ||
      current.sourceDigest !== submission.sourceDigest
    ) {
      return {
        accepted: false,
        reason: 'mismatched-generation-or-source-digest',
        adoptedCount: 0,
      }
    }
    const byFile = new Map<string, IndexEdge[]>()
    for (const edge of submission.edges) {
      const list = byFile.get(edge.from) ?? []
      list.push({ ...edge, confidence: 'precise' })
      byFile.set(edge.from, list)
    }
    for (const [file, edges] of byFile.entries()) {
      this.preciseEdgesByProjectFile.set(
        `${submission.projectRoot}\0${file}`,
        edges,
      )
    }
    return {
      accepted: true,
      adoptedCount: submission.edges.length,
    }
  }

  getPreciseEdgesForFile(projectRoot: string, relPath: string): IndexEdge[] {
    return (
      this.preciseEdgesByProjectFile.get(`${projectRoot}\0${relPath}`) ?? []
    )
  }

  /**
   * Executes an external LSP stdio worker bound to the project's active
   * generation and `AbortSignal`, then adopts the resulting precise edges only
   * if the generation and sourceDigest still match when the worker finishes.
   */
  async runLspProducer(params: {
    projectRoot: string
    language: SupportedCodeMapLanguage
    relativePaths: readonly string[]
    binary?: string
    args?: readonly string[]
    probes?: ReadonlyArray<{
      relativePath: string
      line: number
      character: number
      symbolName?: string
    }>
    fromProjectConfiguredTool?: boolean
    hostApproved?: boolean
    timeoutMs?: number
    env?: NodeJS.ProcessEnv
  }): Promise<{
    workerStatus: 'ok' | 'unavailable' | 'refused' | 'aborted' | 'timeout' | 'failed'
    accepted: boolean
    adoptedCount: number
    reason?: string
  }> {
    const basis = this.projectGenerations.get(params.projectRoot)
    if (!basis) {
      return {
        workerStatus: 'refused',
        accepted: false,
        adoptedCount: 0,
        reason: 'project-basis-not-initialized',
      }
    }
    const { runLspWorker } = await import('./lsp-worker')
    const signal = this.activeControllers.get(params.projectRoot)?.signal
    const res = await runLspWorker({
      ...params,
      signal,
    })
    if (res.status !== 'ok') {
      return {
        workerStatus: res.status,
        accepted: false,
        adoptedCount: 0,
        reason: res.reason,
      }
    }
    const adopted = this.adoptPreciseEdges({
      projectRoot: params.projectRoot,
      generation: basis.generation,
      sourceDigest: basis.sourceDigest,
      language: params.language,
      edges: res.edges,
      fromProjectConfiguredTool: params.fromProjectConfiguredTool,
      hostApproved: params.hostApproved,
    })
    return {
      workerStatus: res.status,
      accepted: adopted.accepted,
      adoptedCount: adopted.adoptedCount,
      reason: adopted.reason,
    }
  }

  dispose(): void {
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer)
    }
    this.debounceTimers.clear()
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort()
    }
    this.activeControllers.clear()
  }
}
