import {
  createDependencyCommandPolicy,
  dependencyCommandPolicy,
  dependencyManagers,
  dependencyOperations,
} from '@codebuff/common/tools/dependency-commands'

import { publisher } from '../constants'

import type { DependencyManager, DependencyOperation } from '@codebuff/common/tools/dependency-commands'
import type { TerminalExecutionStatus } from '@codebuff/common/tools/params/tool/run-terminal-command'
import type { ReadFilesItemV1 } from '@codebuff/common/tools/results/filesystem'
import type { ToolCall } from '../types/agent-definition'
import type { SecretAgentDefinition } from '../types/secret-agent-definition'

type HandleSteps = NonNullable<SecretAgentDefinition['handleSteps']>

// SDK and CLI template transport serializes handleSteps as source. This body
// has no module closures: the shared policy is its only runtime dependency.
function* dependencySteps(
  { params }: Parameters<HandleSteps>[0],
  policy: typeof dependencyCommandPolicy,
): ReturnType<HandleSteps> {
  const {
    buildDependencyCommand, isDependencyPackage, isDependencyWorkspaceName,
    supportedDependencyOperations,
  } = policy

  const jsManifest = ['package.json']
  const dependencyFiles: Record<DependencyManager, { manifests: readonly string[]; lockfiles: readonly string[] }> = {
    npm: { manifests: jsManifest, lockfiles: ['package-lock.json', 'npm-shrinkwrap.json'] },
    pnpm: { manifests: jsManifest, lockfiles: ['pnpm-lock.yaml'] },
    yarn: { manifests: jsManifest, lockfiles: ['yarn.lock'] },
    bun: { manifests: jsManifest, lockfiles: ['bun.lock', 'bun.lockb'] },
    uv: { manifests: ['pyproject.toml'], lockfiles: ['uv.lock'] },
    poetry: { manifests: ['pyproject.toml'], lockfiles: ['poetry.lock'] },
    pip: { manifests: ['requirements.txt', 'pyproject.toml', 'setup.py', 'setup.cfg'], lockfiles: [] },
    cargo: { manifests: ['Cargo.toml'], lockfiles: ['Cargo.lock'] },
    go: { manifests: ['go.mod'], lockfiles: ['go.sum'] },
    dotnet: { manifests: [], lockfiles: ['packages.lock.json'] },
    bundler: { manifests: ['Gemfile'], lockfiles: ['Gemfile.lock'] },
    composer: { manifests: ['composer.json'], lockfiles: ['composer.lock'] },
    swift: { manifests: ['Package.swift'], lockfiles: ['Package.resolved'] },
    dart: { manifests: ['pubspec.yaml'], lockfiles: ['pubspec.lock'] },
    flutter: { manifests: ['pubspec.yaml'], lockfiles: ['pubspec.lock'] },
    mix: { manifests: ['mix.exs'], lockfiles: ['mix.lock'] },
    maven: { manifests: ['pom.xml'], lockfiles: [] },
    gradle: { manifests: ['build.gradle', 'build.gradle.kts'], lockfiles: ['gradle.lockfile'] },
  }
  const guardFiles = ['scripts/dependency-provenance-guard.ts', 'scripts/types-declaration-guard.ts']
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
  const safePath = (value: string) =>
    !/[\\:\0\r\n]/.test(value) && value.split('/').every((part) => part && part !== '.' && part !== '..')
  const at = (cwd: string, file: string) => cwd === '.' ? file : `${cwd}/${file}`
  const directory = (file: string) => file.slice(0, Math.max(0, file.lastIndexOf('/'))) || '.'

  function singleJson(result: unknown) {
    const part = Array.isArray(result) && result.length === 1 ? result[0] : undefined
    return isRecord(part) && part.type === 'json' && isRecord(part.value) ? part.value : undefined
  }

  function startingCwd(root: unknown, cwd: string) {
    if (typeof root !== 'string' || root.includes('\0')) return undefined
    const sep = root.startsWith('/') ? '/' : /^(?:[a-zA-Z]:\\|\\\\)/.test(root) ? '\\' : undefined
    if (!sep) return undefined
    if (cwd === '.') return root
    return `${root.endsWith(sep) ? root : root + sep}${cwd.replaceAll('/', sep)}`
  }

  type NonExit = Exclude<TerminalExecutionStatus, { kind: 'exited' }>['kind']
  const nonExitKinds: readonly NonExit[] = [
    'refused', 'failed-to-start', 'timed-out', 'cancelled', 'background-started',
    'cleanup-uncertain', 'output-limit', 'log-failed', 'signalled', 'missing',
    'malformed', 'legacy-unclassified',
  ]
  const nonExit = (kind: NonExit): TerminalExecutionStatus => ({ version: 1, kind })

  // The native tool validates the wire schema; require the positive facts
  // needed here as well. A legacy exit, prose status, or mismatched echo is
  // not execution evidence, regardless of what stdout claims.
  function observeTerminal(result: unknown, command: string, expectedCwd: string) {
    const receipt = singleJson(result)
    const status = receipt?.executionStatus
    let executionStatus: TerminalExecutionStatus
    if (!receipt) {
      executionStatus = nonExit(result == null || (Array.isArray(result) && result.length === 0) ? 'missing' : 'malformed')
    } else if (receipt.kind === 'native_tool_result_error' || receipt.command !== command) {
      executionStatus = nonExit('malformed')
    } else if (status === undefined) {
      executionStatus = nonExit('legacy-unclassified')
    } else if (!isRecord(status) || status.version !== 1) {
      executionStatus = nonExit('malformed')
    } else if (status.kind !== 'exited') {
      const kind = status.kind as NonExit
      executionStatus = nonExit(nonExitKinds.includes(kind) &&
        !(kind === 'refused' && (receipt.exitCode !== undefined || receipt.processId !== undefined))
        ? kind : 'malformed')
    } else if (status.source === 'legacy-exit-code') {
      executionStatus = nonExit('legacy-unclassified')
    } else if (status.source !== 'host' || typeof status.exitCode !== 'number' ||
      !Number.isSafeInteger(status.exitCode) || status.exitCode < 0 ||
      receipt.exitCode !== status.exitCode || receipt.startingCwd !== expectedCwd ||
      ['error', 'errorMessage', 'executionRefusal', 'dirtyObservationRefusal', 'executionSignal', 'backgroundProcessStatus', 'processId', 'logError'].some((key) => receipt[key] !== undefined) ||
      ['timedOut', 'spawnFailed', 'permissionDenied', 'safetyPreflightFailed'].some((key) => receipt[key] !== undefined && receipt[key] !== false) ||
      (receipt.status !== undefined && receipt.status !== (status.exitCode === 0 ? 'passed' : 'failed')) ||
      receipt.executionWaitStatusSource === 'not-observed' || receipt.executionWaitStatusSource === 'bwrap-status-ambiguous' ||
      receipt.logPersisted === false || receipt.logComplete === false ||
      (receipt.processCleanup !== undefined && (!isRecord(receipt.processCleanup) ||
        receipt.processCleanup.status !== 'complete' || receipt.processCleanup.satisfiesSelectedTier !== true ||
        !isRecord(receipt.processCleanup.output) || receipt.processCleanup.output.complete !== true))) {
      executionStatus = nonExit('malformed')
    } else {
      executionStatus = { version: 1, kind: 'exited', exitCode: status.exitCode, source: 'host' }
    }
    return { ...receipt, command, executionStatus }
  }

  type FileTarget = { path: string; role: 'manifest' | 'lockfile' }
  type FileImage =
    | { kind: 'present'; rawHash: string; size: number }
    | { kind: 'missing' }
    | { kind: 'unknown' }

  function fileReads(result: unknown, paths: readonly string[]) {
    const receipt = singleJson(result)
    const items = new Map<string, ReadFilesItemV1 | undefined>()
    if (receipt?.kind === 'read_files_result' && receipt.version === 1 && Array.isArray(receipt.results)) {
      const indexByPath = new Map(paths.map((path, index) => [path, index]))
      for (const item of receipt.results) {
        if (!isRecord(item) || item.selector !== 'file' || typeof item.path !== 'string' || !indexByPath.has(item.path)) continue
        items.set(item.path, items.has(item.path) || item.requestIndex !== indexByPath.get(item.path)
          ? undefined : item as ReadFilesItemV1)
      }
    }
    return items
  }

  function fileImage(item: ReadFilesItemV1 | undefined): FileImage {
    if (item?.selector === 'file') {
      if (item.status === 'error') return { kind: item.error.code === 'not_found' ? 'missing' : 'unknown' }
      const basis = item.editAnchor?.rawBasis
      if (item.status === 'ok' && item.complete === true && item.metadataComplete === true &&
        item.template === false && !item.truncation && basis?.version === 1 && basis.scope === 'whole' &&
        (basis.view === 'descriptor' || basis.view === 'adapter_bytes') &&
        typeof basis.rawHash === 'string' && /^sha256:[a-f0-9]{64}$/.test(basis.rawHash) &&
        basis.rawHash === basis.documentRawHash && Number.isSafeInteger(basis.documentBytes) &&
        basis.documentBytes >= 0 && basis.startByte === 0 && basis.endByteExclusive === basis.documentBytes) {
        // Whole-byte observations, not command-owned postimages. Do not
        // reconstruct exact bytes from the tool's normalized display text.
        return { kind: 'present', rawHash: basis.rawHash, size: basis.documentBytes }
      }
    }
    return { kind: 'unknown' }
  }

  function manifestJson(item: ReadFilesItemV1 | undefined) {
    if (item?.selector !== 'file' || item.status !== 'ok' || typeof item.content !== 'string') return undefined
    try {
      const parsed: unknown = JSON.parse(item.content)
      return isRecord(parsed) ? parsed : undefined
    } catch {
      return undefined
    }
  }

  function hasDeclaredJsWorkspace(root: Record<string, unknown>, memberPath: string) {
    const declaration = root.workspaces
    const patterns = isRecord(declaration) ? declaration.packages : declaration
    // Do not approximate complex globs or ignore negations. Support exact
    // directory paths and single-level * segments only.
    if (!Array.isArray(patterns) || !patterns.every((pattern): pattern is string =>
      typeof pattern === 'string' && pattern.split('/').every((part) => /^([\w@-][\w.@-]*|\*)$/.test(part)))) return false
    const memberSegments = directory(memberPath).split('/')
    return patterns.some((pattern) => {
      const segments = pattern.split('/')
      return segments.length === memberSegments.length && segments.every((segment, index) =>
        segment === memberSegments[index] || (segment === '*' && !memberSegments[index]?.startsWith('.')))
    })
  }

  function npmMajor(version: unknown) {
    const match = typeof version === 'string' && /^(?:npm )?v?(\d+)\.\d+\.\d+(?:$|[-+])/.exec(version)
    return match ? Number(match[1]) : undefined
  }

  function compareImages(before: FileImage, after: FileImage): boolean | null {
    if (before.kind === 'unknown' || after.kind === 'unknown') return null
    if (before.kind === 'present' && after.kind === 'present') {
      return before.rawHash !== after.rawHash || before.size !== after.size
    }
    return before.kind !== after.kind
  }

  function readPaths(paths: string[]): ToolCall<'read_files'> {
    return { toolName: 'read_files', input: { paths }, includeToolCall: false }
  }

  const manager = (typeof params?.manager === 'string' ? params.manager : '') as DependencyManager
  const operation = (typeof params?.operation === 'string' ? params.operation : '') as DependencyOperation
  const emit = (
    status: 'success' | 'partial' | 'failed' | 'unsupported' | 'invalid' | 'refused' | 'indeterminate',
    message: string,
    extra: Record<string, unknown> = {},
  ): ToolCall<'set_output'> => ({
    toolName: 'set_output',
    input: { data: { schemaVersion: 2, status, manager, operation, message, ...extra } },
    includeToolCall: false,
  })
  const supportedOperations = supportedDependencyOperations(manager)
  if (!supportedOperations.includes(operation)) {
    yield emit('unsupported', `Manager '${manager}' does not support '${operation}' here.`, { supportedOperations })
    return
  }
  const capability = dependencyFiles[manager]

  const packages = params?.packages === undefined ? [] : params.packages
  if (!Array.isArray(packages) || !Array.from(packages).every((value): value is string => isDependencyPackage(manager, value))) {
    yield emit('invalid', 'Package specifications must be supported named operands, not paths, URLs, patterns, or flags.')
    return
  }
  const workspace = params?.workspace
  if (workspace !== undefined && !isDependencyWorkspaceName(workspace)) {
    yield emit('invalid', 'The workspace selector must be an exact package name.')
    return
  }
  const cwd = typeof params?.cwd === 'string' && params.cwd !== './'
    ? params.cwd.replace(/^\.\//, '').replace(/\/$/, '') : '.'
  if ((params?.cwd !== undefined && typeof params.cwd !== 'string') || (cwd !== '.' && !safePath(cwd))) {
    yield emit('invalid', 'cwd must be a project-relative directory without traversal.')
    return
  }
  if ((operation === 'add' || operation === 'remove') && (packages.length === 0 ||
    (manager === 'dotnet' && packages.length !== 1))) {
    yield emit('invalid', manager === 'dotnet' ? 'dotnet add/remove requires exactly one package.' : `${operation} requires explicit packages.`)
    return
  }
  const command = buildDependencyCommand(manager, operation, packages, workspace)
  if (!command || (workspace && cwd !== '.')) {
    yield emit('unsupported', 'This command cannot honor the requested dependency selection without widening scope.')
    return
  }

  const { toolResult: environmentResult } = yield {
    toolName: 'inspect_environment', input: {}, includeToolCall: false,
  } as ToolCall<'inspect_environment'>
  const environment = singleJson(environmentResult)
  const manifests = environment?.manifests
  const expectedCwd = startingCwd(environment?.cwd, cwd)
  if (!environment || environment.kind === 'native_tool_result_error' || !expectedCwd || !Array.isArray(manifests) ||
    !manifests.every((value): value is string => typeof value === 'string' && safePath(value))) {
    yield emit('indeterminate', 'Repository dependency scope could not be inspected; no command was dispatched.')
    return
  }
  const tool = isRecord(environment.tools) ? environment.tools[manager] : undefined
  if (isRecord(tool) && tool.available === false) {
    yield emit('refused', `The environment did not confirm that '${manager}' is available.`)
    return
  }
  const matchesManifest = (path: string) => capability.manifests.includes(path.split('/').at(-1)!) ||
    (manager === 'dotnet' && /\.(?:csproj|sln)$/.test(path))
  const workspaceRecords: unknown[] = Array.isArray(environment.workspaces) ? environment.workspaces : []
  const workspaces = workspaceRecords.filter(isRecord)
  const evidence = workspaces.find((entry) => entry.root === cwd &&
    typeof entry.manifest === 'string' && matchesManifest(entry.manifest))
  const detectedManager = evidence?.confidence === 'confirmed' ? evidence.manager
    : !evidence && cwd === '.' && capability.manifests === jsManifest ? environment.packageManager : undefined
  if (typeof detectedManager === 'string' && detectedManager !== manager) {
    yield emit('invalid', `Selected manager '${manager}' conflicts with repository evidence for '${detectedManager}'.`, { detectedManager })
    return
  }
  if (cwd !== '.' && manifests.some((path) => matchesManifest(path) &&
    (directory(path) === '.' || cwd.startsWith(`${directory(path)}/`)))) {
    yield emit('unsupported', 'cwd has an ancestor dependency project; use a supported explicit selector rather than assuming the command stays in the subdirectory.')
    return
  }

  let workspaceManifest: string | undefined
  if (workspace) {
    const candidates = [...new Set(manifests.filter((path) => path.endsWith('/package.json')))]
    if (candidates.length === 0 || candidates.length > 100) {
      yield emit('unsupported', 'Could not resolve the workspace to a single discovered package manifest.')
      return
    }
    const { toolResult } = yield readPaths(candidates)
    const reads = fileReads(toolResult, candidates)
    const members = candidates.map((path) => ({ path, manifest: manifestJson(reads.get(path)) }))
    const matches = members.filter(({ manifest }) => manifest?.name === workspace)
    const ambiguousNpmPath = manager === 'npm' && candidates.some((path) => path !== matches[0]?.path &&
      (directory(path) === workspace || path.startsWith(`${workspace}/`)))
    if (matches.length !== 1 || ambiguousNpmPath || members.some(({ path, manifest }) =>
      !manifest || fileImage(reads.get(path)).kind !== 'present')) {
      yield emit('unsupported', 'Could not resolve the workspace to a single complete package manifest.')
      return
    }
    workspaceManifest = matches[0].path
  }
  const mainManifests = manager === 'dotnet'
    ? [...new Set(manifests.filter((path) => matchesManifest(path) && directory(path) === cwd))]
    : capability.manifests.map((name) => at(cwd, name))
  if (mainManifests.length === 0 || (manager === 'dotnet' && mainManifests.length !== 1)) {
    yield emit('unsupported', 'The command needs an unambiguous dependency manifest in cwd.')
    return
  }
  // Probe known lock paths directly, including candidates not present in the
  // cached environment inventory. Only a typed not_found read proves absence.
  const targets: FileTarget[] = mainManifests.map((path) => ({ path, role: 'manifest' }))
  if (workspaceManifest) targets.push({ path: workspaceManifest, role: 'manifest' })
  const lockRoots = workspaceManifest ? [cwd, directory(workspaceManifest)] : [cwd]
  for (const root of lockRoots) for (const name of capability.lockfiles) {
    targets.push({ path: at(root, name), role: 'lockfile' })
  }
  const paths = targets.map(({ path }) => path)
  const { toolResult: beforeResult } = yield readPaths(paths)
  const beforeReads = fileReads(beforeResult, paths)
  const before = targets.map((target) => ({ ...target, image: fileImage(beforeReads.get(target.path)) }))
  const absentBasis = before.some(({ image }) => image.kind === 'unknown')
  const selectedManifest = mainManifests.find((path) => fileImage(beforeReads.get(path)).kind === 'present')
  if (absentBasis || !selectedManifest ||
    (workspaceManifest && manifestJson(beforeReads.get(workspaceManifest))?.name !== workspace)) {
    yield emit(absentBasis ? 'indeterminate' : 'refused', 'A complete dependency preimage for the requested scope was not available; no command was dispatched.', {
      dependencySnapshots: before,
    })
    return
  }

  if (capability.manifests === jsManifest) {
    const root = manifestJson(beforeReads.get(selectedManifest))
    if (!root) {
      yield emit('indeterminate', 'The selected package manifest is not a JSON object; no command was dispatched.')
      return
    }
    const pin = root.packageManager
    const managerPin = typeof pin === 'string' && /^([a-z]+)@(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)$/.exec(pin)
    if (pin !== undefined && !managerPin) {
      yield emit('unsupported', 'The selected package manifest has an unsupported packageManager declaration; no command was dispatched.')
      return
    }
    if (managerPin && managerPin[1] !== manager) {
      yield emit('invalid', `Selected manager '${manager}' conflicts with the packageManager declaration.`, { detectedManager: managerPin[1] })
      return
    }
    if (workspaceManifest && (root.name === workspace ||
      ((manager === 'npm' || manager === 'yarn') && !hasDeclaredJsWorkspace(root, workspaceManifest)))) {
      yield emit('unsupported', 'The selector does not identify a unique declared workspace in this project; no command was dispatched.')
      return
    }
    if (workspaceManifest && manager === 'npm' && [
      npmMajor(managerPin && managerPin[2]), npmMajor(isRecord(tool) ? tool.version : undefined),
    ].some((major) => major !== undefined && major < 7)) {
      yield emit('unsupported', 'The known npm version predates workspace support; no command was dispatched.')
      return
    }
  }

  const timeoutSeconds = typeof params?.timeout_seconds === 'number' &&
    Number.isFinite(params.timeout_seconds) && params.timeout_seconds > 0
    ? Math.max(1, Math.min(1800, Math.floor(params.timeout_seconds))) : -1
  const { toolResult: terminalResult } = yield {
    toolName: 'run_terminal_command',
    input: { command, cwd, process_type: 'SYNC', timeout_seconds: timeoutSeconds },
    includeToolCall: false,
  } as ToolCall<'run_terminal_command'>
  const terminal = observeTerminal(terminalResult, command, expectedCwd)
  const execution = terminal.executionStatus
  const evidenceFields = { detectedManager, manifests, workspace: cwd, manifest: workspaceManifest ?? selectedManifest, dependencySnapshots: before, commands: [command], results: [terminal] }
  if (execution.kind === 'refused') {
    yield emit('refused', 'The terminal refused the dependency command.', evidenceFields)
    return
  }
  const { toolResult: afterResult } = yield readPaths(paths)
  const afterReads = fileReads(afterResult, paths)
  const filesChanged = before.map(({ image, ...target }) => {
    const after = fileImage(afterReads.get(target.path))
    return { ...target, before: image, after, changed: compareImages(image, after) }
  })
  const changed = filesChanged.some((file) => file.changed === true)
  const unknown = filesChanged.some((file) => file.changed === null)
  if (execution.kind !== 'exited' || execution.exitCode !== 0) {
    // A before/after read is not ownership evidence. Neither write_file nor
    // a newly authorized delete can bind a command-owned postimage to a
    // guarded restore. Never overwrite/delete potentially concurrent bytes.
    const uncertain = execution.kind !== 'exited' || unknown
    const rollbackRequired = changed || uncertain
    yield emit(changed ? 'partial' : uncertain ? 'indeterminate' : 'failed',
      execution.kind === 'exited' ? `Dependency command exited with code ${execution.exitCode}.` : `No confirmed dependency command exit (${execution.kind}).`, {
        ...evidenceFields, verification: { filesChanged, attribution: 'before-after-observation' }, rollbackRequired,
        rollbackReceipt: {
          schemaVersion: 2, status: rollbackRequired ? 'incomplete' : 'not_needed',
          ...(rollbackRequired && { reason: changed ? 'postimage_ownership_unavailable' : 'outcome_unconfirmed' }),
          restoredFiles: [], deletedCreatedFiles: [],
          undeletedCreatedFiles: filesChanged.filter((file) => file.role === 'lockfile' && file.before.kind === 'missing' && file.after.kind === 'present').map((file) => file.path),
          results: filesChanged.map(({ changed, ...file }) => ({
            ...file,
            status: changed === null || (execution.kind !== 'exited' && changed === false) ? 'unknown'
              : changed === false ? 'unchanged' : file.after.kind === 'missing' ? 'missing' : 'unowned',
          })),
        },
      })
    return
  }

  // Known repo guards are validation work, not a dependency shell escape.
  const { toolResult: guardResult } = yield readPaths(guardFiles)
  const guardReads = fileReads(guardResult, guardFiles)
  const presentGuards = guardFiles.filter((path) => {
    const item = guardReads.get(path)
    return item && item.status !== 'error'
  })
  const guards = { paths: presentGuards, status: presentGuards.length ? 'deferred' :
    guardFiles.every((path) => fileImage(guardReads.get(path)).kind === 'missing') ? 'not_detected' : 'unknown' }
  const manifestMissing = filesChanged.some((file) => file.role === 'manifest' && file.before.kind === 'present' && file.after.kind === 'missing')
  const verified = !unknown && !manifestMissing && guards.status === 'not_detected'
  yield emit(verified ? 'success' : 'partial', verified
    ? changed ? 'Dependency command exited successfully; changes to tracked dependency files were observed. Command ownership was not established.' : 'Dependency command exited successfully; tracked dependency files were unchanged.'
    : 'Dependency command exited successfully, but dependency file verification or repository validation remains incomplete.', {
    ...evidenceFields, verification: { filesChanged, guards, attribution: 'before-after-observation' }, rollbackRequired: false,
  })
}

const handleSteps: HandleSteps = (context) => dependencySteps(context, dependencyCommandPolicy)
// Compose only trusted module source, never config, params or tool results.
// The SDK/CLI's existing .toString() materialization then gets both the exact
// generator and its shared policy, without importing from the user's cwd.
handleSteps.toString = () => `function* (context) {
  yield* (${dependencySteps.toString()})(context, (${createDependencyCommandPolicy.toString()})());
}`

const definition: SecretAgentDefinition = {
  id: 'dependency-manager',
  publisher,
  displayName: 'Dependency Manager',
  spawnerPrompt:
    'Performs a structured dependency add, remove, sync, restore, or update when the user explicitly requested dependency mutation. Select the manager from repository manifests; never pass arbitrary shell. Requires params.manager and params.operation.',
  inputSchema: {
    params: {
      type: 'object',
      properties: {
        manager: { type: 'string', enum: [...dependencyManagers] },
        operation: { type: 'string', enum: [...dependencyOperations] },
        packages: { type: 'array', items: { type: 'string' }, description: 'Exact package specifications requested by the user.' },
        workspace: { type: 'string', description: 'Exact package name for supported JavaScript workspace operations.' },
        cwd: { type: 'string', description: 'Project-relative directory of the selected manifest.' },
        timeout_seconds: { type: 'number', minimum: 1, maximum: 1800, description: 'Optional wall-clock bound for the package-manager command.' },
      },
      required: ['manager', 'operation'],
    },
  },
  outputMode: 'structured_output',
  includeMessageHistory: false,
  toolNames: [],
  programmaticToolNames: ['inspect_environment', 'read_files', 'run_terminal_command', 'set_output'],
  terminalPermissionProfile: 'dependency-mutation',
  spawnableAgents: [],
  systemPrompt: 'You are a deterministic polyglot dependency manager. You construct bounded package-manager commands from structured inputs and never execute arbitrary shell.',
  instructionsPrompt: 'Use repository environment evidence to confirm the manager. Never widen a workspace or package selector, chain commands, use global installation, or mutate dependencies merely because validation reported a missing package.',
  handleSteps,
}

export default definition
