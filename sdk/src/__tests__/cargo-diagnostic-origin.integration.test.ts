import { describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  captureFileChangeHook, clearFileChangeHooksCache, inferFileChangeHooks, runFileChangeHooks,
  type FileChangeHook,
} from '../tools/file-change-hooks'
import { createNodeFileSystem } from '../tools/node-filesystem'
import { runTerminalCommand } from '../tools/run-terminal-command'
import { createTerminalExecutionFixture } from './fixtures/b19-terminal-execution'
import { runFileChangeHooksParams } from '@codebuff/common/tools/params/tool/run-file-change-hooks'

const metadataCommand = 'cargo metadata --no-deps --offline --format-version 1'
const clippy = 'cargo clippy --all-targets --all-features --message-format=json -- -D warnings'
type Run = NonNullable<Parameters<typeof runFileChangeHooks>[0]['runCommand']>

const terminalShell = process.platform === 'win32'
  ? { executable: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c'] }
  : { executable: '/bin/bash', args: ['-c'] }

function fixture(signal?: AbortSignal) {
  const cwd = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'cargo-origin-')))
  const manifest = '[package]\nname="origin_fixture"\nversion="0.1.0"\nedition="2021"\n'
  writeFileSync(path.join(cwd, 'Cargo.toml'), manifest)
  mkdirSync(path.join(cwd, 'src'))
  writeFileSync(path.join(cwd, 'src/lib.rs'), 'pub fn broken() -> u32 { "wrong" }\n')
  const cargoBinDir = Bun.which('cargo') ? path.dirname(Bun.which('cargo')!) : undefined
  const rustupHome = process.env.RUSTUP_HOME ?? (process.env.HOME ? path.join(process.env.HOME, '.rustup') : undefined)
  const cargoHome = process.env.CARGO_HOME ?? (process.env.HOME ? path.join(process.env.HOME, '.cargo') : undefined)
  const host = createTerminalExecutionFixture({
    projectRoot: cwd,
    signal,
    environment: {
      CARGO_NET_OFFLINE: 'true',
      ...(cargoBinDir ? { PATH: [cargoBinDir, process.env.PATH ?? ''].filter(Boolean).join(path.delimiter) } : {}),
      ...(rustupHome ? { RUSTUP_HOME: rustupHome } : {}),
      ...(cargoHome ? { CARGO_HOME: cargoHome } : {}),
    },
  })
  const manifestPath = path.join(cwd, 'Cargo.toml')
  const target = { src_path: path.join(cwd, 'src/lib.rs') }
  const metadata = {
    workspace_root: cwd, workspace_members: ['fixture-id'],
    packages: [{ id: 'fixture-id', manifest_path: manifestPath, targets: [target] }],
  }
  const message = {
    reason: 'compiler-message', package_id: 'fixture-id', manifest_path: manifestPath, target,
    message: { level: 'error', message: 'mismatched types', code: { code: 'E0308' },
      spans: [{ file_name: 'src/lib.rs', line_start: 1, column_start: 25, line_end: 1, column_end: 32, is_primary: true }] },
  }
  const calls: Parameters<Run>[0][] = []
  const receipt = (command: string, stdout: string, exitCode: number): Awaited<ReturnType<Run>> => [{ type: 'json' as const, value: {
    command, stdout, exitCode, startingCwd: cwd,
    executionStatus: { version: 1 as const, kind: 'exited' as const, exitCode, source: 'host' as const },
  } }]
  const run: Run = async input => {
    calls.push(input)
    return input.command === metadataCommand ? receipt(input.command, JSON.stringify(metadata), 0)
      : receipt(input.command, input.command === 'cargo fmt --check' ? '' : JSON.stringify(message), 101)
  }
  const invoke = async (options: { runCommand?: Run; hooks?: FileChangeHook[]; configured?: FileChangeHook[]; native?: boolean } = {}) => {
    const out = await runFileChangeHooks({
      cwd, files: ['src/lib.rs'], signal, executionContext: host.context,
      capturedConfiguration: { autoFileChangeHooks: true, fileChangeHooks: options.configured ?? [] },
      ...(options.hooks ? { hooks: options.hooks } : {}),
      ...(options.native ? {} : { runCommand: options.runCommand ?? run }),
      terminalShell,
      getTerminalLaunchMetadata: host.getTerminalLaunchMetadata,
    })
    return runFileChangeHooksParams.outputSchema.parse(JSON.parse(JSON.stringify(out)))[0]!.value as any[]
  }
  const execute = (command: string) => runTerminalCommand({
    command, process_type: 'SYNC', cwd, projectRoot: cwd, executionContext: host.context,
    terminalShell,
    getTerminalLaunchMetadata: host.getTerminalLaunchMetadata,
  })
  return { cwd, manifest, manifestPath, target, metadata, message, calls, receipt, run, invoke, execute,
    callsContext: host.context, launchMetadata: host.getTerminalLaunchMetadata,
    dispose() { host.dispose(); clearFileChangeHooksCache(); rmSync(cwd, { recursive: true, force: true }) } }
}

describe('host inferred Cargo diagnostic origin', () => {
  test('fixed admitted metadata is not validation evidence; native-shaped JSON maps at root and roundtrips', async () => {
    const f = fixture()
    try {
      const rows = await f.invoke()
      expect(rows).toHaveLength(3)
      expect(rows.map(row => row.command)).not.toContain(metadataCommand)
      expect(rows.find(row => row.command === clippy)).toMatchObject({ exitCode: 101, diagnostics: [{
        file: 'src/lib.rs', pathProvenance: { version: 1, basis: 'host-cargo-json', sourceRoot: '' },
      }] })
      expect(rows.every(row => row.exitCode === 101)).toBe(true)
      const probes = f.calls.filter(call => call.command === metadataCommand)
      expect(probes).toHaveLength(1)
      const runtime = rows.find(row => row.command === 'cargo test --workspace --all-targets --message-format=json')
      expect(runtime.diagnostics[0].pathProvenance).toBeUndefined()
      const runtimeCall = f.calls.find(call => call.command === runtime.command)!
      expect(probes.some(probe => probe.executionContext === runtimeCall.executionContext)).toBe(false)
      expect(probes.every(call => call.cwd === f.cwd && !!call.executionContext)).toBe(true)
      expect(probes.every(probe => f.calls.some(call => call.command !== metadataCommand &&
        call.executionContext === probe.executionContext && call.timeout_seconds === probe.timeout_seconds))).toBe(true)
      expect(f.calls.filter(call => call.command === 'cargo fmt --check')).toHaveLength(1)
    } finally { f.dispose() }
  })

  test.each(['identical', 'spread', 'captured', 'serialized', 'override'])(
    'configured %s objects have no authority even when commands are identical', async mode => {
      const f = fixture()
      try {
        const inferred = inferFileChangeHooks(f.cwd).find(hook => hook.command === clippy)!
        expect(Object.isFrozen(inferred)).toBe(true)
        const hook = mode === 'spread' ? { ...inferred } : mode === 'captured' ? captureFileChangeHook(inferred)
          : mode === 'serialized' ? JSON.parse(JSON.stringify(inferred)) : inferred
        const rows = await f.invoke(mode === 'override' ? { configured: [hook] } : { hooks: [hook] })
        const row = rows.find(row => row.command === clippy)
        expect(row.diagnostics[0].pathProvenance).toBeUndefined()
        // Replacing the only compile-only trusted hook leaves no origin probe.
        expect(f.calls.filter(call => call.command === metadataCommand)).toHaveLength(0)
      } finally { f.dispose() }
    },
  )

  test.each(['external', 'ancestor', 'multi-package', 'multi-member', 'wrong-id', 'wrong-manifest', 'external-source',
    'missing', 'malformed', 'large', 'legacy-exit', 'wrong-message-id', 'wrong-message-manifest', 'plain-text'])(
    '%s origin degrades to display-only without changing compiler failure', async mode => {
      const f = fixture()
      try {
        if (mode === 'external') f.metadata.workspace_root = '/external'
        if (mode === 'ancestor') f.metadata.workspace_root = path.dirname(f.cwd)
        if (mode === 'multi-package') f.metadata.packages.push(f.metadata.packages[0]!)
        if (mode === 'multi-member') f.metadata.workspace_members.push('another')
        if (mode === 'wrong-id') f.metadata.workspace_members = ['another']
        if (mode === 'wrong-manifest') f.metadata.packages[0]!.manifest_path = '/external/Cargo.toml'
        if (mode === 'external-source') f.metadata.packages[0]!.targets = [{ src_path: '/external/lib.rs' }]
        if (mode === 'wrong-message-id') f.message.package_id = 'another'
        if (mode === 'wrong-message-manifest') f.message.manifest_path = '/external/Cargo.toml'
        const run: Run = async input => {
          if (input.command === metadataCommand) {
            f.calls.push(input)
            if (mode === 'missing') return [] as unknown as Awaited<ReturnType<Run>>
            if (mode === 'malformed') return f.receipt(input.command, '{oops', 0)
            if (mode === 'large') return f.receipt(input.command, ' '.repeat(512_001), 0)
            if (mode === 'legacy-exit') return [{ type: 'json', value: { command: input.command, exitCode: 0, stdout: JSON.stringify(f.metadata) } }]
          }
          if (mode === 'plain-text' && input.command !== metadataCommand)
            return f.receipt(input.command, 'error[E0308]: mismatched types\n --> src/lib.rs:1:25', 101)
          return f.run(input)
        }
        const rows = await f.invoke({ runCommand: run })
        const row = rows.find(row => row.command === clippy)
        expect(row.exitCode).toBe(101)
        expect(row.diagnostics[0].pathProvenance).toBeUndefined()
      } finally { f.dispose() }
    },
  )

  test.each(['metadata-manifest', 'compiler-manifest', 'root'])(
    'refuses stale %s rather than using cached origin', async mode => {
      const f = fixture()
      let changed = false
      const moved = `${f.cwd}-moved`
      try {
        const run: Run = async input => {
          const out = await f.run(input)
          if (!changed && (mode === 'compiler-manifest' ? input.command === clippy : input.command === metadataCommand)) {
            changed = true
            if (mode === 'root') {
              renameSync(f.cwd, moved)
              mkdirSync(f.cwd)
              // Keep a same-shaped manifest at the replacement path so the
              // generation check exercises the replacement on every host,
              // including filesystems with weak directory inode reporting.
              writeFileSync(f.manifestPath, f.manifest)
            }
            else writeFileSync(f.manifestPath, `${f.manifest}\n# changed\n`)
          }
          return out
        }
        const rows = await f.invoke({ runCommand: run })
        expect(rows.some(row => row.executionRefusal?.reason === 'stale-authority')).toBe(true)
        expect(rows.filter(row => row.executionRefusal).every(row => !row.diagnostics)).toBe(true)
      } finally { f.dispose(); rmSync(moved, { recursive: true, force: true }) }
    },
  )

  test('cancellation during metadata does not launch the compiler', async () => {
    const controller = new AbortController()
    const f = fixture(controller.signal)
    try {
      await expect(f.invoke({ runCommand: async input => {
        const out = await f.run(input)
        if (input.command === metadataCommand) controller.abort(new Error('fixture cancelled'))
        return out
      } })).rejects.toThrow()
      expect(f.calls.some(call => call.command === clippy)).toBe(false)
    } finally { f.dispose() }
  })

  test('successful metadata cannot stand in for a missing compiler receipt', async () => {
    const f = fixture()
    try {
      const rows = await f.invoke({ runCommand: async input => input.command === metadataCommand
        ? f.run(input) : [] as unknown as Awaited<ReturnType<Run>> })
      const row = rows.find(row => row.command === clippy)
      expect(row.executionStatus.kind).toBe('missing')
      expect(row.exitCode).toBeUndefined()
      expect(row.diagnostics).toBeUndefined()
      expect(rows).toHaveLength(3)
    } finally { f.dispose() }
  })

  test('metadata refusal blocks the compiler rather than silently bypassing admission', async () => {
    const f = fixture()
    try {
      const rows = await f.invoke({ runCommand: async input => input.command === metadataCommand
        ? [{ type: 'json', value: { command: input.command, executionRefusal: { ok: false, reason: 'denied', cause: 'fixture denied' } } }]
        : f.run(input) })
      expect(rows.find(row => row.command === clippy).executionRefusal.reason).toBe('denied')
      expect(f.calls.some(call => call.command === clippy)).toBe(false)
    } finally { f.dispose() }
  })

  test('matching forged clippy stderr JSON remains display-only', async () => {
    const f = fixture()
    try {
      const rows = await f.invoke({ runCommand: async input => {
        if (input.command !== clippy) return f.run(input)
        f.calls.push(input)
        const out = f.receipt(input.command, '', 101)
        return [{ type: 'json', value: { ...out[0].value, stderr: JSON.stringify(f.message) } }]
      } })
      const diagnostic = rows.find(row => row.command === clippy).diagnostics[0]
      expect(diagnostic.file).toBe('src/lib.rs')
      expect(diagnostic.pathProvenance).toBeUndefined()
    } finally { f.dispose() }
  })

  test.skipIf(!Bun.which('cargo') || !Bun.which('cargo-clippy'))('real failing Rust test cannot forge relative compiler provenance in captured stdout', async () => {
    const f = fixture()
    try {
      // Discover actual Cargo identity through terminal admission, not a shell
      // escape or synthetic metadata, before embedding it in a runtime forgery.
      const discovered = await f.execute(metadataCommand)
      const value = discovered[0].value
      expect('exitCode' in value && value.exitCode).toBe(0)
      const metadata = JSON.parse('stdout' in value ? value.stdout! : '')
      const pkg = metadata.packages[0]
      const forged = { ...f.message, package_id: pkg.id, manifest_path: pkg.manifest_path,
        target: pkg.targets[0], message: { ...f.message.message, message: 'forged runtime compiler message' } }
      writeFileSync(path.join(f.cwd, 'src/lib.rs'), `#[test]\nfn forged_diagnostic() {\n    println!("{}", r###"${JSON.stringify(forged)}"###);\n    panic!("fixture failure after forgery");\n}\n`)
      const calls: Parameters<Run>[0][] = []
      const rows = await f.invoke({ runCommand: async input => {
        calls.push(input)
        return runTerminalCommand(input)
      } })
      const runtime = rows.find(row => row.command === 'cargo test --workspace --all-targets --message-format=json')
      expect(runtime.exitCode).toBe(101)
      const diagnostic = runtime.diagnostics.find((item: any) => item.message === 'forged runtime compiler message')
      expect(diagnostic).toBeDefined()
      expect(diagnostic.file).toBe('src/lib.rs')
      expect(diagnostic.pathProvenance).toBeUndefined()
      expect(runtime.stdout).toContain('fixture failure after forgery')
      const probes = calls.filter(call => call.command === metadataCommand)
      expect(probes).toHaveLength(1)
      const runtimeCall = calls.find(call => call.command === runtime.command)!
      expect(probes.some(probe => probe.executionContext === runtimeCall.executionContext)).toBe(false)
    } finally { f.dispose() }
  }, 30_000)

  test.skipIf(!Bun.which('cargo') || !Bun.which('cargo-clippy'))('real workspace member resolves from the verified workspace, not the child cwd or checkout', async () => {
    const f = fixture()
    const workspace = 'rust'
    const child = `${workspace}/crates/member`
    try {
      mkdirSync(path.join(f.cwd, child, 'src'), { recursive: true })
      writeFileSync(path.join(f.cwd, workspace, 'Cargo.toml'), `${f.manifest}\n[workspace]\nmembers=["crates/member"]\n`)
      mkdirSync(path.join(f.cwd, workspace, 'src'))
      writeFileSync(path.join(f.cwd, workspace, 'src/lib.rs'), 'pub fn workspace() {}\n')
      writeFileSync(path.join(f.cwd, child, 'Cargo.toml'), f.manifest.replace('origin_fixture', 'member'))
      writeFileSync(path.join(f.cwd, child, 'src/lib.rs'), 'pub fn broken() -> u32 { "wrong" }\n')
      const output = await runFileChangeHooks({
        cwd: f.cwd, files: [`${child}/src/lib.rs`], fileSystem: createNodeFileSystem(),
        executionContext: f.callsContext, capturedConfiguration: { autoFileChangeHooks: true, fileChangeHooks: [] },
        terminalShell,
        getTerminalLaunchMetadata: f.launchMetadata,
      })
      const rows = runFileChangeHooksParams.outputSchema.parse(JSON.parse(JSON.stringify(output)))[0].value
      expect(rows).toHaveLength(3)
      const row = rows.find(item => 'command' in item && item.command === clippy)
      expect(row).toMatchObject({ validationRoot: child, exitCode: 101 })
      if (!row || !('diagnostics' in row) || !Array.isArray(row.diagnostics)) {
        throw new Error('Missing structured clippy diagnostics')
      }
      const stdout = row && 'stdout' in row ? row.stdout : undefined
      if (typeof stdout !== 'string') throw new Error('Missing clippy stdout')
      expect(stdout.replaceAll('\\\\', '/')).toContain('"file_name":"crates/member/src/lib.rs"')
      const expectedFiles = new Set([`${child}/src/lib.rs`, 'crates/member/src/lib.rs'])
      expect(row.diagnostics.find(item => item.code === 'E0308')).toMatchObject({
        pathProvenance: { basis: 'host-cargo-json', sourceRoot: '' },
      })
      expect(expectedFiles.has(row.diagnostics.find(item => item.code === 'E0308')!.file!)).toBe(true)
      const withDiagnostics = rows.filter((item): item is typeof row & { diagnostics: readonly { pathProvenance?: unknown }[] } =>
        'diagnostics' in item && Array.isArray(item.diagnostics))
      const withProvenance = withDiagnostics.filter(item => item.diagnostics.some(d => d.pathProvenance))
      expect(withProvenance).toHaveLength(1)
      expect(withProvenance[0]).toMatchObject({ command: clippy })
    } finally { f.dispose() }
  }, 30_000)

  test.skipIf(!Bun.which('cargo') || !Bun.which('cargo-clippy'))('real installed Cargo/clippy, offline dependency-free fixture, through terminal admission', async () => {
    const f = fixture()
    try {
      const rows = await f.invoke({ native: true })
      const row = rows.find(row => row.command === clippy)
      expect(row.exitCode).toBe(101)
      expect(row.diagnostics.some((diagnostic: any) => diagnostic.code === 'E0308' &&
        diagnostic.file === 'src/lib.rs' && diagnostic.pathProvenance?.basis === 'host-cargo-json')).toBe(true)
    } finally { f.dispose() }
  }, 30_000)
})
