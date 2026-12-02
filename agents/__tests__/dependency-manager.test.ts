import { describe, expect, test } from 'bun:test'
import path from 'node:path'

import { buildReadFilesResultV1 } from '../../common/src/tools/results/filesystem'
import {
  captureTextDocument,
  getRawReadBasis,
} from '../../common/src/util/byte-text'
import { getContentHash, getExactContentHash } from '../../common/src/util/content-hash'
import dependencyManager from '../dependency-manager/dependency-manager'

import type { ReadFilesItemV1 } from '../../common/src/tools/results/filesystem'
import type { ToolCall } from '../types/agent-definition'

const present = (raw: string) => ({
  kind: 'present',
  rawHash: getExactContentHash(raw),
  size: Buffer.byteLength(raw),
})
const missing = { kind: 'missing' }
const fixtureRoot = path.resolve('dependency-fixture')
const exited = (exitCode: number) => ({ version: 1, kind: 'exited', exitCode, source: 'host' })
const terminalExit = (command: string, exitCode: number, cwd = '.') => ({
  command, exitCode, startingCwd: path.resolve(fixtureRoot, cwd), executionStatus: exited(exitCode),
})
const nativeError = {
  kind: 'native_tool_result_error',
  version: 1,
  toolName: 'run_terminal_command',
  lifecycle: { state: 'failed' },
  error: { code: 'internal_error', message: 'Fixture terminal failed', retryable: false },
  issueCount: 1,
}

const npmSync = { manager: 'npm', operation: 'sync' }
const baseManifest = '{"name":"fixture"}\n'

function fakeFileRead(path: string, files: Map<string, string>, requestIndex: number): ReadFilesItemV1 {
  const raw = files.get(path)
  const base = { selector: 'file' as const, requestIndex, path }
  if (raw === undefined) return {
    ...base,
    status: 'error',
    error: { code: 'not_found', message: `${path} not found`, retryable: false },
  }
  const document = captureTextDocument(raw, { view: 'adapter_bytes' })
  const lines = document.maxCapabilityLine
  return {
    ...base,
    status: 'ok',
    complete: true,
    metadataComplete: true,
    template: false,
    // Programmatic read_files receives the rendered observation and the raw
    // basis, not rawSourceContent. BOM and CRLF are intentionally lost here.
    content: document.observation,
    editAnchor: {
      startLine: 1,
      endLine: lines,
      contentHash: getContentHash(document.observation),
      readCapability: 'fixture-whole-read',
      rawBasis: getRawReadBasis(document, 1, lines, 'whole'),
    },
  }
}

type Fixture = {
  files?: Record<string, string>
  environment?: Record<string, unknown>
  read?: (item: ReadFilesItemV1, afterCommand: boolean) => ReadFilesItemV1
  manager?: (files: Map<string, string>, command: string) => unknown[]
}

const json = (value: unknown) => ({ type: 'json', value })

// No actual shell, executable lookup, dependency installation or network.
// The fake manager edits only this fixture's map and emits synthetic receipts.
function run(params: Record<string, unknown>, fixture: Fixture = {}) {
  const files = new Map(Object.entries(fixture.files ?? { 'package.json': baseManifest }))
  const terminals: ToolCall<'run_terminal_command'>['input'][] = []
  const reads: string[][] = []
  const generator = dependencyManager.handleSteps!({ params, agentState: {} as never, logger: {} as never })
  let step = generator.next()
  while (!step.done && typeof step.value === 'object' && 'toolName' in step.value) {
    const call = step.value
    expect(call.includeToolCall).toBe(false)
    let toolResult: unknown[]
    switch (call.toolName) {
      case 'inspect_environment':
        // Intentionally stale inventory even after dispatch. Absence must come
        // from an explicit read, not omission from cached discovery.
        toolResult = [json({ cwd: fixtureRoot, manifests: [], lockfiles: [], ...fixture.environment })]
        break
      case 'read_files': {
        const paths = call.input.paths!
        reads.push(paths)
        const items = paths.map((path, index) => {
          const item = fakeFileRead(path, files, index)
          return fixture.read?.(item, terminals.length > 0) ?? item
        })
        toolResult = [json(buildReadFilesResultV1(items))]
        break
      }
      case 'run_terminal_command':
        terminals.push(call.input)
        toolResult = fixture.manager?.(files, call.input.command) ??
          [json(terminalExit(call.input.command, 0, call.input.cwd))]
        break
      case 'set_output':
        return { data: call.input.data, files, terminals, reads }
      default:
        throw new Error(`Unexpected tool call: ${call.toolName}`)
    }
    step = generator.next({ toolResult: toolResult as never, agentState: {} as never, stepsComplete: false })
  }
  throw new Error('Missing dependency-manager output')
}

const workspaceFixture = {
  'package.json': '{"name":"fixture","workspaces":["packages/*"]}',
  'packages/server/package.json': '{"name":"@scope/server"}',
}
const workspaceManifest = { manifests: ['package.json', 'packages/server/package.json'] }

describe('dependency-manager', () => {
  test('exposes no model-facing tools or unguarded rollback writes', () => {
    expect(dependencyManager.terminalPermissionProfile).toBe('dependency-mutation')
    expect(dependencyManager.toolNames).toEqual([])
    expect(dependencyManager.programmaticToolNames).toEqual([
      'inspect_environment', 'read_files', 'run_terminal_command', 'set_output',
    ])
  })

  test.each([
    [{ manager: 'npm', operation: 'add', packages: ['prom-client'], workspace: '@scope/server' }, workspaceFixture, "npm install -w '@scope/server' 'prom-client'"],
    [{ manager: 'pnpm', operation: 'add', packages: ['prom-client'], workspace: '@scope/server' }, workspaceFixture, "pnpm --filter '@scope/server' add --fail-if-no-match 'prom-client'"],
    [{ manager: 'yarn', operation: 'add', packages: ['prom-client'], workspace: '@scope/server' }, workspaceFixture, "yarn workspace '@scope/server' add 'prom-client'"],
    [{ manager: 'yarn', operation: 'sync' }, { 'package.json': baseManifest }, 'yarn install'],
    [{ manager: 'uv', operation: 'sync' }, { 'pyproject.toml': '[project]\n' }, 'uv sync'],
    [{ manager: 'uv', operation: 'update', packages: ['requests', 'urllib3'] }, { 'pyproject.toml': '[project]\n' }, "uv sync --upgrade-package 'requests' --upgrade-package 'urllib3'"],
    [{ manager: 'uv', operation: 'update' }, { 'pyproject.toml': '[project]\n' }, 'uv sync --upgrade'],
    [{ manager: 'cargo', operation: 'add', packages: ['serde'], cwd: './crates/core' }, { 'crates/core/Cargo.toml': '[package]\n' }, "cargo add 'serde'"],
    [{ manager: 'go', operation: 'sync' }, { 'go.mod': 'module fixture\n' }, 'go mod tidy'],
    [{ manager: 'composer', operation: 'add', packages: ['vendor/pkg'] }, { 'composer.json': '{}' }, "composer require 'vendor/pkg'"],
    [{ manager: 'swift', operation: 'restore' }, { 'Package.swift': '// fixture\n' }, 'swift package resolve'],
    [{ manager: 'flutter', operation: 'add', packages: ['http'] }, { 'pubspec.yaml': 'name: fixture\n' }, "flutter pub add 'http'"],
    [{ manager: 'mix', operation: 'sync' }, { 'mix.exs': '# fixture\n' }, 'mix deps.get'],
    [{ manager: 'maven', operation: 'restore' }, { 'pom.xml': '<project />' }, 'mvn dependency:resolve'],
    [{ manager: 'gradle', operation: 'restore' }, { 'build.gradle': '// fixture\n' }, 'gradle dependencies'],
  ] as const)('dispatches only the exact bounded command for %o', (params, files, command) => {
    const result = run(params, { files, environment: workspaceManifest })
    expect(result.terminals).toEqual([{ command, cwd: 'cwd' in params ? 'crates/core' : '.', process_type: 'SYNC', timeout_seconds: -1 }])
  })

  test.each([
    [{ manager: 'maven', operation: 'add', packages: ['test-only'] }, 'unsupported'],
    [{ manager: 'npm', operation: 'add', packages: ['--ignore-scripts'] }, 'invalid'],
    [{ manager: 'npm', operation: 'add', packages: 'prom-client' }, 'invalid'],
    [{ manager: 'dotnet', operation: 'add', packages: ['One', 'Two'] }, 'invalid'],
    [{ manager: 'yarn', operation: 'update' }, 'unsupported'],
    [{ manager: 'yarn', operation: 'update', workspace: '@scope/server' }, 'unsupported'],
    [{ manager: 'yarn', operation: 'sync', workspace: '@scope/server' }, 'unsupported'],
    [{ manager: 'pnpm', operation: 'update', workspace: '@scope/*' }, 'invalid'],
    [{ manager: 'pnpm', operation: 'add', packages: ['prom-client'], workspace: '@scope/server...' }, 'invalid'],
    [{ manager: 'npm', operation: 'add', packages: ['prom-client'], workspace: 'packages' }, 'unsupported'],
    [{ manager: 'bun', operation: 'add', packages: ['prom-client'], workspace: '@scope/server' }, 'unsupported'],
    [{ manager: 'uv', operation: 'sync', workspace: '@scope/server' }, 'unsupported'],
    [{ manager: 'uv', operation: 'update', packages: ['requests>=2'] }, 'unsupported'],
    [{ manager: 'npm', operation: 'sync', packages: ['prom-client'] }, 'unsupported'],
    [{ manager: 'npm', operation: 'add', packages: ['file:./another-project'] }, 'invalid'],
    [{ manager: 'npm', operation: 'remove', packages: ['prom-client@4'] }, 'unsupported'],
    [{ manager: 'go', operation: 'add', packages: ['./...'] }, 'invalid'],
    [{ manager: 'go', operation: 'update', packages: ['example.com/module@none'] }, 'invalid'],
    [{ manager: 'swift', operation: 'update', packages: ['example'] }, 'unsupported'],
    [{ manager: 'go', operation: 'update' }, 'unsupported'],
    [{ manager: 'npm', operation: 'update', cwd: 'packages/server' }, 'unsupported'],
    [{ manager: 'npm', operation: 'sync', cwd: '../other' }, 'invalid'],
  ] as const)('does not launch or widen scope for %o', (params, status) => {
    const result = run(params, { files: workspaceFixture, environment: workspaceManifest })
    expect(result.terminals).toEqual([])
    expect(result.data).toMatchObject({ status })
  })

  test.each(['npm', 'yarn'])('does not treat an undeclared nested manifest as a %s workspace', (manager) => {
    const { data, terminals } = run({ manager, operation: 'add', packages: ['fixture-pkg'], workspace: '@scope/server' }, {
      files: { ...workspaceFixture, 'package.json': baseManifest }, environment: workspaceManifest,
    })
    expect(terminals).toEqual([])
    expect(data).toMatchObject({ status: 'unsupported' })
  })

  test('refuses a workspace selector also naming the root package', () => {
    const { data, terminals } = run({ manager: 'pnpm', operation: 'add', packages: ['fixture-pkg'], workspace: '@scope/server' }, {
      files: { ...workspaceFixture, 'package.json': '{"name":"@scope/server","workspaces":["packages/*"]}' },
      environment: workspaceManifest,
    })
    expect(terminals).toEqual([])
    expect(data).toMatchObject({ status: 'unsupported' })
  })

  test('refuses stale manager evidence contradicted by the exact manifest', () => {
    const { data, terminals } = run(npmSync, {
      files: { 'package.json': '{"name":"fixture","packageManager":"pnpm@9.0.0"}' },
      environment: { ...workspaceManifest, packageManager: 'npm' },
    })
    expect(terminals).toEqual([])
    expect(data).toMatchObject({ status: 'invalid', detectedManager: 'pnpm' })
  })

  test('refuses scoped npm when its declared or observed version predates workspaces', () => {
    const params = { manager: 'npm', operation: 'add', packages: ['fixture-pkg'], workspace: '@scope/server' }
    for (const fixture of [
      { files: { ...workspaceFixture, 'package.json': '{"name":"fixture","packageManager":"npm@6.14.18","workspaces":["packages/*"]}' }, environment: workspaceManifest },
      { files: workspaceFixture, environment: { ...workspaceManifest, tools: { npm: { available: true, version: '6.14.18' } } } },
    ]) {
      const { data, terminals } = run(params, fixture)
      expect(terminals).toEqual([])
      expect(data).toMatchObject({ status: 'unsupported' })
    }
  })

  test('refuses conflicting or explicitly unavailable managers before dispatch', () => {
    const conflict = run(npmSync, { environment: { packageManager: 'pnpm' } })
    expect(conflict.terminals).toEqual([])
    expect(conflict.data).toMatchObject({ status: 'invalid', detectedManager: 'pnpm' })
    const unavailable = run({ manager: 'uv', operation: 'sync' }, {
      files: { 'pyproject.toml': '[project]\n' },
      environment: { tools: { uv: { available: false } } },
    })
    expect(unavailable.terminals).toEqual([])
    expect(unavailable.data).toMatchObject({ status: 'refused' })
  })

  test.each([
    ['missing', () => [], 'missing', 'indeterminate'],
    ['legacy', (command: string) => [json({ command, exitCode: 0 })], 'legacy-unclassified', 'indeterminate'],
    ['native failure', () => [json(nativeError)], 'malformed', 'indeterminate'],
    ['contradictory native error', (command: string) => [json({ ...nativeError, command, executionStatus: exited(0) })], 'malformed', 'indeterminate'],
    ['legacy-derived exit', (command: string) => [json({ command, executionStatus: { ...exited(0), source: 'legacy-exit-code' } })], 'legacy-unclassified', 'indeterminate'],
    ['mismatched command', () => [json({ command: 'npm update', executionStatus: exited(0) })], 'malformed', 'indeterminate'],
    ['missing wait echo', (command: string) => [json({ command, executionStatus: exited(0) })], 'malformed', 'indeterminate'],
    ['wrong cwd', (command: string) => [json(terminalExit(command, 0, 'other-scope'))], 'malformed', 'indeterminate'],
    ['mixed result', (command: string) => [{ type: 'text', text: 'failed' }, json(terminalExit(command, 0))], 'malformed', 'indeterminate'],
    ['contradictory exit', (command: string) => [json({ ...terminalExit(command, 0), exitCode: 9 })], 'malformed', 'indeterminate'],
    ['contradictory timeout flag', (command: string) => [json({ ...terminalExit(command, 0), timedOut: true })], 'malformed', 'indeterminate'],
    ['contradictory refusal', (command: string) => [json({ ...terminalExit(command, 1), executionStatus: { version: 1, kind: 'refused' } })], 'malformed', 'indeterminate'],
    ['timeout', (command: string) => [json({ command, exitCode: 0, executionStatus: { version: 1, kind: 'timed-out' } })], 'timed-out', 'indeterminate'],
    ['cleanup uncertain', (command: string) => [json({ command, executionStatus: { version: 1, kind: 'cleanup-uncertain' } })], 'cleanup-uncertain', 'indeterminate'],
    ['policy refused', (command: string) => [json({ command, executionStatus: { version: 1, kind: 'refused' } })], 'refused', 'refused'],
  ] as const)('never reports success for %s', (_name, receipt, kind, status) => {
    const { data } = run(npmSync, { manager: (_files, command) => receipt(command) })
    expect(data).toMatchObject({ status, results: [{ executionStatus: { version: 1, kind } }] })
  })

  test('reports newly created lockfiles as changes even with stale environment discovery', () => {
    const lock = '\uFEFF{"lockfileVersion":3}\r\n'
    const { data, reads } = run({ ...npmSync, timeout_seconds: 30 }, {
      manager: (files, command) => {
        files.set('package-lock.json', lock)
        return [json(terminalExit(command, 0))]
      },
    })
    expect(reads[0]).toContain('package-lock.json')
    expect(data).toMatchObject({ status: 'success', verification: { filesChanged: expect.arrayContaining([
      { path: 'package-lock.json', role: 'lockfile', before: missing, after: present(lock), changed: true },
    ]) } })
  })

  test('leaves exact postimages, including concurrent bytes and a new lockfile, untouched on nonzero exit', () => {
    const before = '\uFEFF{"name":"fixture"}\r\n'
    const concurrent = '{"name":"fixture"}\n' // same rendered text, different bytes
    const lock = '\uFEFFpartial\r\n'
    const { data, files, terminals } = run({ ...npmSync, timeout_seconds: 30 }, {
      files: { 'package.json': before },
      manager: (disk, command) => {
        disk.set('package.json', 'manager partial write')
        disk.set('package-lock.json', lock)
        disk.set('package.json', concurrent) // user edit before the post-read
        return [json(terminalExit(command, 1))]
      },
    })
    expect(terminals[0]?.timeout_seconds).toBe(30)
    expect([...files]).toEqual([['package.json', concurrent], ['package-lock.json', lock]])
    expect(data).toMatchObject({
      status: 'partial', rollbackRequired: true,
      rollbackReceipt: {
        schemaVersion: 2, status: 'incomplete', restoredFiles: [], deletedCreatedFiles: [],
        undeletedCreatedFiles: ['package-lock.json'],
        results: expect.arrayContaining([
          { path: 'package.json', role: 'manifest', status: 'unowned', before: present(before), after: present(concurrent) },
          { path: 'package-lock.json', role: 'lockfile', status: 'unowned', before: missing, after: present(lock) },
        ]),
      },
    })
  })

  test('reports a removed tracked path as missing without recreating it on failure', () => {
    const { data, files } = run(npmSync, {
      manager: (disk, command) => {
        disk.delete('package.json')
        return [json(terminalExit(command, 1))]
      },
    })
    expect(files.has('package.json')).toBe(false)
    expect(data).toMatchObject({ status: 'partial', rollbackRequired: true, rollbackReceipt: {
      status: 'incomplete', reason: 'postimage_ownership_unavailable', restoredFiles: [],
      results: expect.arrayContaining([expect.objectContaining({ path: 'package.json', status: 'missing', after: missing })]),
    } })
  })

  test('recognizes an exact unchanged preimage after nonzero exit without claiming it restored anything', () => {
    const { data } = run(npmSync, { manager: (_files, command) => [json(terminalExit(command, 1))] })
    expect(data).toMatchObject({ status: 'failed', rollbackRequired: false, rollbackReceipt: {
      status: 'not_needed', restoredFiles: [], deletedCreatedFiles: [],
      results: expect.arrayContaining([expect.objectContaining({ path: 'package.json', status: 'unchanged' })]),
    } })
  })

  test.each([
    ['truncated', (item: ReadFilesItemV1): ReadFilesItemV1 => ({ selector: 'file', requestIndex: item.requestIndex, path: item.path, status: 'partial', complete: false, template: false, content: 'prefix', truncation: { reason: 'character_limit' } })],
    ['no whole-byte basis', (item: ReadFilesItemV1): ReadFilesItemV1 => item.selector === 'file' && item.status === 'ok' ? { ...item, editAnchor: undefined } : item],
  ] as const)('treats %s as unknown rather than missing or unchanged', (_label, unavailable) => {
    const before = run(npmSync, { read: (item) => item.path === 'package.json' ? unavailable(item) : item })
    expect(before.terminals).toEqual([])
    expect(before.data).toMatchObject({ status: 'indeterminate' })
    const after = run(npmSync, {
      read: (item, afterCommand) => afterCommand && item.path === 'package.json' ? unavailable(item) : item,
    })
    expect(after.data).toMatchObject({ status: 'partial', verification: { filesChanged: expect.arrayContaining([
      expect.objectContaining({ path: 'package.json', after: { kind: 'unknown' }, changed: null }),
    ]) } })
  })

  test('leaves a newly written lockfile alone when its postimage cannot be read', () => {
    const path = 'package-lock.json'
    const { data, files } = run(npmSync, {
      manager: (disk, command) => { disk.set(path, 'retained bytes'); return [json(terminalExit(command, 1))] },
      read: (item, afterCommand) => afterCommand && item.path === path ?
        { selector: 'file', requestIndex: item.requestIndex, path, status: 'error', error: { code: 'io_error', message: 'Cannot observe', retryable: true } } : item,
    })
    expect(files.get(path)).toBe('retained bytes')
    expect(data).toMatchObject({ status: 'indeterminate', rollbackRequired: true, rollbackReceipt: {
      status: 'incomplete', deletedCreatedFiles: [], results: expect.arrayContaining([
        expect.objectContaining({ path, status: 'unknown' }),
      ]),
    } })
  })

  test('defers repository guards instead of executing them through the dependency terminal', () => {
    const { data, terminals } = run(npmSync, { files: {
      'package.json': baseManifest,
      'scripts/dependency-provenance-guard.ts': '// fixture guard',
    } })
    expect(terminals).toHaveLength(1)
    expect(data).toMatchObject({ status: 'partial', verification: { guards: { status: 'deferred' } } })
  })
})
