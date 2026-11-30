import { expect, spyOn, test } from 'bun:test'
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { getEffectiveAgentToolNames } from '@codebuff/agent-runtime/util/agent-tool-names'
import { buildDependencyCommand } from '@codebuff/common/tools/dependency-commands'
import { getExactContentHash } from '@codebuff/common/util/content-hash'
import dependencyManager from '../../../agents/dependency-manager/dependency-manager'
import { OpenbuffClient } from '../client'
import { runTerminalCommand } from '../tools/run-terminal-command'
import { refuseByDeclaredTerminalProfile } from '../tools/terminal-profile-bound'
import { createTerminalExecutionFixture } from './fixtures/b19-terminal-execution'
import { sdkCallbackOptions } from './sdk-callback-fixture'

import type { LaunchEvent } from '@codebuff/common/types/contracts/execution-context'
import type { CodebuffSpawn } from '@codebuff/common/types/spawn'
import type { HarnessApprovalRequest } from '../services/harness-enforcement'
import type { TerminalPermissionProfile } from '../tools/terminal-command-policy'

const npm = buildDependencyCommand('npm', 'add', ['@scope/pkg@^2'], 'server')!
const pnpm = buildDependencyCommand(
  'pnpm',
  'add',
  ['fixture-pkg'],
  '@scope/server',
)!
const uv = buildDependencyCommand('uv', 'update', ['requests', 'urllib3'])!
const absent = buildDependencyCommand('yarn', 'sync', [])!
const shell = '/bin/bash'

test.skipIf(process.platform === 'win32' || !existsSync(shell))(
  'dependency dispatch intersects role, host policy and approval before inert manager launch',
  async () => {
    expect([npm, pnpm, uv, absent].every(Boolean)).toBe(true)
    const root = mkdtempSync(
      path.join(tmpdir(), 'openbuff-dependency-admission-'),
    )
    const bin = path.join(root, 'bin')
    const launched: string[] = []
    const unexpected: string[] = []
    const approvedCommands = new Set([npm, pnpm, uv, absent])
    mkdirSync(bin)
    // Deliberately no real managers, registry clients, or even git in PATH.
    // These POSIX scripts only use a builtin to record their exact arguments.
    for (const manager of ['npm', 'pnpm', 'uv']) {
      writeFileSync(
        path.join(bin, manager),
        `#!/bin/sh\nprintf '%s\\n' "$@" > ${manager}.argv\n`,
        { mode: 0o700 },
      )
    }
    const guardedSpawn: CodebuffSpawn = (
      executable,
      argv = [],
      options = {},
    ) => {
      if (
        executable !== shell ||
        argv.length !== 2 ||
        argv[0] !== '-c' ||
        !approvedCommands.has(argv[1]!) ||
        options.env?.PATH !== bin ||
        options.cwd !== root
      ) {
        unexpected.push(JSON.stringify({ executable, argv }))
        throw new Error('Unexpected dispatch in inert dependency fixture')
      }
      launched.push(argv[1]!)
      return spawn(executable, [...argv], options)
    }
    async function run(
      command: string,
      policy: TerminalPermissionProfile,
      approved = true,
      cwd = root,
    ) {
      const host = createTerminalExecutionFixture({
        projectRoot: root,
        policy,
        environment: { PATH: bin },
        spawn: guardedSpawn,
        authorize(input) {
          expect(
            input.classification.effects.map((effect) => effect.action),
          ).toContain('dependency-install')
          return approved
            ? {
                ok: true,
                basis: 'explicit-policy',
                decisionId: 'fixture-approved',
              }
            : {
                ok: false,
                reason: 'denied',
                cause: 'Fixture operator declined dependency mutation',
              }
        },
      })
      try {
        // Same role ceiling followed by the real host terminal path as SDK run.ts.
        const result =
          refuseByDeclaredTerminalProfile({
            command,
            declaredProfile: 'dependency-mutation',
            hostProfile: policy,
            mode: 'assistant',
            projectRoot: root,
            cwd,
          }) ??
          (await runTerminalCommand({
            command,
            mode: 'assistant',
            permission_profile: policy,
            process_type: 'SYNC',
            projectRoot: root,
            cwd,
            timeout_seconds: 5,
            executionContext: host.context,
            terminalShell: { executable: shell, args: ['-c'] },
            getTerminalLaunchMetadata: host.getTerminalLaunchMetadata,
          }))
        return {
          value: result[0]?.value,
          dispatched: host.events.filter(
            (event) => event.phase === 'dispatched',
          ),
        }
      } finally {
        host.dispose()
      }
    }
    try {
      const roleDenied = await run(
        'npm install --prefix=elsewhere fixture-pkg',
        'full-access',
      )
      expect(roleDenied.value).toMatchObject({
        permissionProfile: 'dependency-mutation',
        executionStatus: { version: 1, kind: 'refused' },
      })
      const selectorDenied = await run(
        "yarn workspace 'server' install",
        'full-access',
      )
      expect(selectorDenied.value).toMatchObject({
        permissionProfile: 'dependency-mutation',
        executionStatus: { version: 1, kind: 'refused' },
      })
      const escalations = await Promise.all([
        run(npm, 'full-access', true, bin),
        run('uv sync --package server --upgrade-package requests', 'full-access'),
        run("pnpm --filter '@scope/server...' add --fail-if-no-match fixture-pkg", 'full-access'),
        run('\uFEFFnpm install fixture-pkg', 'full-access'),
        run('bun scripts/dependency-provenance-guard.ts', 'full-access'),
      ])
      for (const denied of escalations) expect(denied.value).toMatchObject({
        permissionProfile: 'dependency-mutation', executionStatus: { version: 1, kind: 'refused' },
      })
      const hostDenied = await run(npm, 'read-only')
      expect(hostDenied.value).toMatchObject({
        permissionProfile: 'read-only',
        executionStatus: { version: 1, kind: 'refused' },
      })
      const operatorDenied = await run(npm, 'full-access', false)
      expect(operatorDenied.value).toMatchObject({
        executionStatus: { version: 1, kind: 'refused' },
        executionRefusal: { reason: 'denied' },
      })
      for (const refused of [
        roleDenied,
        selectorDenied,
        hostDenied,
        operatorDenied,
        ...escalations,
      ])
        expect(refused.dispatched).toEqual([])
      expect(launched).toEqual([])
      expect(existsSync(path.join(root, 'npm.argv'))).toBe(false)

      for (const command of [npm, pnpm, uv]) {
        const accepted = await run(command, 'full-access')
        expect(accepted.value).toMatchObject({
          executionStatus: {
            version: 1,
            kind: 'exited',
            source: 'host',
            exitCode: 0,
          },
        })
        expect(accepted.dispatched).toHaveLength(1)
      }
      expect(readFileSync(path.join(root, 'npm.argv'), 'utf8')).toBe(
        'install\n-w\nserver\n@scope/pkg@^2\n',
      )
      expect(readFileSync(path.join(root, 'pnpm.argv'), 'utf8')).toBe(
        '--filter\n@scope/server\nadd\n--fail-if-no-match\nfixture-pkg\n',
      )
      expect(readFileSync(path.join(root, 'uv.argv'), 'utf8')).toBe(
        'sync\n--upgrade-package\nrequests\n--upgrade-package\nurllib3\n',
      )
      const unavailable = await run(absent, 'full-access')
      expect(unavailable.value).toMatchObject({
        executionStatus: {
          version: 1,
          kind: 'exited',
          source: 'host',
          exitCode: 127,
        },
      })
      expect(launched).toEqual([npm, pnpm, uv, absent])
      expect(unexpected).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

const offlineTest = test.skipIf(process.platform === 'win32' || !existsSync(shell) || !existsSync('/bin/sh'))
const workspaceFiles = {
  'package.json': '{"name":"fixture","private":true,"workspaces":["packages/*"]}\n',
  'packages/server/package.json': '{"name":"@scope/server"}\n',
}
const versionQueries = new Set([
  'git', 'bun', 'node', 'python3', 'rustc', 'go', 'k6', 'cargo', 'uv',
  'poetry', 'mvn', 'gradle', 'dotnet', 'blender',
])

// Exercise the stock generator and real SDK admission, not simulated tool
// outputs. Only the checked vectors may reach a child, in an owned project
// with a PATH containing only inert fixtures (no real toolchains).
async function runStock(options: {
  params: Record<string, unknown>
  files: Record<string, string>
  command?: string
  installed?: boolean
  approve?: boolean
  policy?: 'full-access' | 'read-only'
  change?: { exitCode: 0 | 17; replaceLockAfterExit?: boolean }
}, check: (fixture: {
  result: Awaited<ReturnType<OpenbuffClient['run']>>
  root: string
  approvals: HarnessApprovalRequest[]
  starts: LaunchEvent[]
  argv: string | undefined
}) => void) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'openbuff-stock-dependency-')))
  const project = path.join(root, 'project')
  const bin = path.join(root, 'bin')
  const manager = String(options.params.manager)
  const launched: string[] = []
  const unexpected: string[] = []
  const events: LaunchEvent[] = []
  const approvals: HarnessApprovalRequest[] = []
  const config = path.join(root, 'config.json')
  const argvLog = path.join(project, 'fixture.argv')
  let fetchAttempts = 0
  const forbidNetwork = () => { fetchAttempts++; throw new Error('Dependency fixture forbids network') }
  const network = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(
    async () => forbidNetwork(), { preconnect: forbidNetwork },
  ))
  try {
    mkdirSync(bin)
    mkdirSync(path.join(project, '.git'), { recursive: true })
    // Keep SDK identity/dirty-path reads fully local too. This stub has no
    // subprocesses and no write commands, even if called outside the gate.
    writeFileSync(path.join(bin, 'git'), `#!/bin/sh
case "$*" in
  'rev-parse --show-toplevel') printf '%s\\n' "$PWD" ;;
  'rev-parse --git-common-dir') printf '%s\\n' .git ;;
  '--version') printf '%s\\n' 'git version 2.48.0' ;;
  *) for arg do [ "$arg" != status ] || exit 0; done; exit 128 ;;
esac
`, { mode: 0o700 })
    // SDK selection needs a configured model even though the generator never
    // asks for inference. The fixture rejects all fetch/preconnect attempts.
    writeFileSync(config, JSON.stringify({
      indexing: { enabled: false },
      defaultModel: 'fixture/model',
      providers: { fixture: { type: 'openai-compatible', baseURL: 'http://127.0.0.1:1/v1', models: ['model'] } },
    }))
    for (const [file, body] of Object.entries(options.files)) {
      const target = path.join(project, file)
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, body)
    }
    if (options.installed !== false) {
      const effect = options.change
        ? `printf '%s\\n' '{"name":"manager-postimage","private":true}' > package.json\nprintf '%s\\n' 'manager-lock' > package-lock.json\nexit ${options.change.exitCode}\n`
        : ''
      writeFileSync(path.join(bin, manager), `#!/bin/sh\nif [ "$1" = --version ]; then printf '%s\\n' '${manager} 9.0.0'; exit 0; fi\nprintf '%s\\n' "$@" > fixture.argv\n${effect}`, { mode: 0o700 })
    }
    const guardedSpawn: CodebuffSpawn = (exe, argv = [], optionsForSpawn = {}) => {
      if (optionsForSpawn.env?.PATH === bin && optionsForSpawn.cwd === project) {
        if (exe === 'bash' && argv.length === 2 && argv[0] === '-c' && argv[1] === options.command) {
          launched.push(argv[1]!)
          const child = spawn(shell, [...argv], optionsForSpawn)
          if (options.change?.replaceLockAfterExit) {
            // An unrelated writer wins before the dependency agent's post-read.
            // Use the process event as a barrier; no timing-dependent sleep.
            child.once('exit', () => writeFileSync(path.join(project, 'package-lock.json'), 'user-lock\n'))
          }
          return child
        }
        if ((versionQueries.has(exe) && argv.length === 1 && argv[0] === (exe === 'go' ? 'version' : '--version')) ||
          // This PATH contains only test fixtures, including the inert Git
          // queries required by SDK workspace identity and dirty observation.
          (exe === 'git' && (['status', 'diff', 'shortlog'].includes(argv[5] ?? '') ||
            (argv[0] === 'rev-parse' && argv.length === 2 && ['--show-toplevel', '--git-common-dir'].includes(argv[1]!))))) {
          return spawn(exe, [...argv], optionsForSpawn)
        }
      }
      unexpected.push(JSON.stringify({ exe, argv, cwd: optionsForSpawn.cwd, path: optionsForSpawn.env?.PATH }))
      throw new Error('SDK attempted an unlisted child process')
    }
    const stockOptions = sdkCallbackOptions(project, { fsSource: undefined })
    const client = new OpenbuffClient({
      ...stockOptions,
      userKnowledgeFiles: {},
      repositoryIntelligence: false,
      harnessStateDir: path.join(root, 'harness'),
      hostConfiguration: {
        ...stockOptions.hostConfiguration!,
        environment: { ...stockOptions.hostConfiguration!.environment, PATH: bin, HOME: root },
        selection: { kind: 'explicit', path: config, required: true },
      },
      executionProfile: { policy: options.policy ?? 'full-access', preferredBackend: 'portable-ts', required: ['exact-env'], allowBackendFallback: false },
      approvalMode: 'strict',
      requestApproval: async (request) => {
        if (request.action !== 'dependency-install') {
          // The existing environment inspector classifies some version
          // probes as requiring approval. Approve only its explicit test
          // vectors; guardedSpawn still precludes any real executable.
          return [...versionQueries].some((exe) => request.target ===
            JSON.stringify(['openbuff.argv-command.v1', exe, [exe === 'go' ? 'version' : '--version']]))
        }
        approvals.push(request)
        return options.approve ?? true
      },
      recordExecution: (event) => events.push(event),
      spawnSource: guardedSpawn,
      runTimeoutMs: 10_000,
    })
    const result = await client.run({ agent: dependencyManager, prompt: 'Exercise only the explicit dependency fixture request', params: options.params })
    const starts = events.filter((event) => event.phase === 'dispatched' && event.facts.branchId === 'terminal.sync')
    expect(unexpected).toEqual([])
    expect(fetchAttempts).toBe(0)
    expect(launched).toHaveLength(starts.length)
    check({ result, root: project, approvals, starts, argv: existsSync(argvLog) ? readFileSync(argvLog, 'utf8') : undefined })
  } finally {
    network.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
}

offlineTest.each([
  [{ manager: 'npm', operation: 'add', packages: ['@scope/pkg@^2'], workspace: '@scope/server' }, workspaceFiles,
    "npm install -w '@scope/server' '@scope/pkg@^2'", 'install\n-w\n@scope/server\n@scope/pkg@^2\n'],
  [{ manager: 'pnpm', operation: 'add', packages: ['fixture-pkg'], workspace: '@scope/server' }, { ...workspaceFiles, 'pnpm-workspace.yaml': 'packages:\n  - packages/*\n' },
    "pnpm --filter '@scope/server' add --fail-if-no-match 'fixture-pkg'", '--filter\n@scope/server\nadd\n--fail-if-no-match\nfixture-pkg\n'],
  [{ manager: 'yarn', operation: 'add', packages: ['fixture-pkg'], workspace: '@scope/server' }, workspaceFiles,
    "yarn workspace '@scope/server' add 'fixture-pkg'", 'workspace\n@scope/server\nadd\nfixture-pkg\n'],
  [{ manager: 'yarn', operation: 'sync' }, workspaceFiles, 'yarn install', 'install\n'],
  [{ manager: 'uv', operation: 'update', packages: ['requests', 'urllib3'] }, { 'pyproject.toml': '[project]\nname = "fixture"\n' },
    "uv sync --upgrade-package 'requests' --upgrade-package 'urllib3'", 'sync\n--upgrade-package\nrequests\n--upgrade-package\nurllib3\n'],
] as const)('stock %o uses one admitted hidden command and a positive SDK receipt', async (params, files, command, expectedArgv) => {
  expect(getEffectiveAgentToolNames(dependencyManager)).toEqual([])
  await runStock({ params, files, command }, ({ result, root, approvals, starts, argv }) => {
    expect(approvals, JSON.stringify(result.output)).toMatchObject([{ action: 'dependency-install', target: command }])
    expect(starts).toHaveLength(1)
    expect(argv).toBe(expectedArgv)
    expect(result.output).toMatchObject({ type: 'structuredOutput', value: {
      status: 'success', commands: [command], results: [{
        command, startingCwd: root, exitCode: 0,
        executionStatus: { version: 1, kind: 'exited', source: 'host', exitCode: 0 },
        executionBindingVersion: 2,
        executionBindingDigest: approvals[0]!.executionAuthority!.bindingDigest,
        approvalReceiptId: expect.any(String),
      }],
    } })
  })
})

offlineTest.each([
  [{ manager: 'npm', operation: 'add', workspace: '@scope/server' }, workspaceFiles, true, 'invalid'],
  [{ manager: 'pnpm', operation: 'add', workspace: 'server', packages: ['fixture-pkg'] }, workspaceFiles, true, 'unsupported'],
  [{ manager: 'yarn', operation: 'sync', workspace: '@scope/server' }, workspaceFiles, true, 'unsupported'],
  [{ manager: 'yarn', operation: 'update', packages: ['fixture-pkg'] }, workspaceFiles, true, 'unsupported'],
  [{ manager: 'uv', operation: 'update', workspace: 'server', packages: ['requests'] }, { 'pyproject.toml': '[project]\n' }, true, 'unsupported'],
  [{ manager: 'uv', operation: 'sync' }, { 'pyproject.toml': '[project]\n' }, false, 'refused'],
] as const)('stock %o refuses before dependency dispatch', async (params, files, installed, status) => {
  await runStock({ params, files, installed }, ({ result, approvals, starts, argv }) => {
    expect(result.output).toMatchObject({ type: 'structuredOutput', value: { status } })
    expect(approvals).toEqual([])
    expect(starts).toEqual([])
    expect(argv).toBeUndefined()
  })
})

offlineTest.each(['host', 'operator'] as const)('stock dependency dispatch respects %s denial', async (denial) => {
  const command = 'npm install'
  await runStock({
    params: { manager: 'npm', operation: 'sync' },
    files: workspaceFiles, command,
    policy: denial === 'host' ? 'read-only' : 'full-access',
    approve: denial !== 'operator',
  }, ({ result, approvals, starts, argv }) => {
    expect(approvals.map(({ target }) => target)).toEqual(denial === 'operator' ? [command] : [])
    expect(starts).toEqual([])
    expect(argv).toBeUndefined()
    expect(result.actionOutcomes).toContainEqual(expect.objectContaining({ toolName: 'run_terminal_command', outcome: 'refused' }))
  })
})

offlineTest.each([
  { exitCode: 0 as const, status: 'success', replaceLockAfterExit: false },
  { exitCode: 17 as const, status: 'partial', replaceLockAfterExit: false },
  { exitCode: 17 as const, status: 'partial', replaceLockAfterExit: true },
])('stock dependency observations preserve exact postimages (%o)', async (scenario) => {
  await runStock({
    params: { manager: 'npm', operation: 'sync' },
    files: workspaceFiles,
    command: 'npm install',
    change: scenario,
  }, ({ result, root, starts }) => {
    const lock = scenario.replaceLockAfterExit ? 'user-lock\n' : 'manager-lock\n'
    const manifest = '{"name":"manager-postimage","private":true}\n'
    expect(starts).toHaveLength(1)
    expect(readFileSync(path.join(root, 'package.json'), 'utf8')).toBe(manifest)
    expect(readFileSync(path.join(root, 'package-lock.json'), 'utf8')).toBe(lock)
    expect(result.output).toMatchObject({ type: 'structuredOutput', value: {
      status: scenario.status,
      results: [{ executionStatus: { version: 1, kind: 'exited', source: 'host', exitCode: scenario.exitCode } }],
      verification: {
        attribution: 'before-after-observation',
        filesChanged: expect.arrayContaining([
          { path: 'package.json', role: 'manifest', changed: true,
            before: { kind: 'present', rawHash: getExactContentHash(workspaceFiles['package.json']), size: Buffer.byteLength(workspaceFiles['package.json']) },
            after: { kind: 'present', rawHash: getExactContentHash(manifest), size: Buffer.byteLength(manifest) } },
          { path: 'package-lock.json', role: 'lockfile', changed: true, before: { kind: 'missing' },
            after: { kind: 'present', rawHash: getExactContentHash(lock), size: Buffer.byteLength(lock) } },
        ]),
      },
      rollbackRequired: scenario.exitCode !== 0,
      ...(scenario.exitCode !== 0 && { rollbackReceipt: {
        status: 'incomplete', reason: 'postimage_ownership_unavailable',
        restoredFiles: [], deletedCreatedFiles: [], undeletedCreatedFiles: ['package-lock.json'],
        results: expect.arrayContaining([{ path: 'package-lock.json', role: 'lockfile', status: 'unowned',
          before: { kind: 'missing' }, after: { kind: 'present', rawHash: getExactContentHash(lock), size: Buffer.byteLength(lock) } }]),
      } }),
    } })
  })
})

offlineTest('stock agent defers repository guards without granting a terminal exception', async () => {
  await runStock({
    params: { manager: 'npm', operation: 'sync' },
    command: 'npm install',
    files: { ...workspaceFiles, 'scripts/dependency-provenance-guard.ts': 'throw new Error("not an admitted command")' },
  }, ({ result, starts }) => {
    expect(starts).toHaveLength(1)
    expect(result.output).toMatchObject({ type: 'structuredOutput', value: {
      status: 'partial', verification: { guards: { status: 'deferred', paths: ['scripts/dependency-provenance-guard.ts'] } },
    } })
  })
})
