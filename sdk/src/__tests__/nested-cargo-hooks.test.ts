import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { createTerminalExecutionFixture } from './fixtures/b19-terminal-execution'
import { clearFileChangeHooksCache, runFileChangeHooks, type FileChangeHook } from '../tools/file-change-hooks'
import { runFileChangeHooksParams } from '@codebuff/common/tools/params/tool/run-file-change-hooks'
import { createNodeFileSystem } from '../tools/node-filesystem'
import { discoverCargoHookOwners } from '../tools/cargo-hook-ownership'
import type { CodebuffFileSystem } from '@codebuff/common/types/filesystem'

const clippy = 'cargo clippy --all-targets --all-features --message-format=json -- -D warnings'
const metadata = 'cargo metadata --no-deps --offline --format-version 1'
type Run = NonNullable<Parameters<typeof runFileChangeHooks>[0]['runCommand']>
const cleanups: (() => void)[] = []
afterEach(() => { mock.restore(); for (const cleanup of cleanups.splice(0)) cleanup(); clearFileChangeHooksCache() })

function fixture(roots = ['packages/nested-crate']) {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), 'nested-cargo-hooks-')))
  fs.mkdirSync(path.join(cwd, 'src'))
  fs.writeFileSync(path.join(cwd, 'src/lib.rs'), 'pub fn repository_root() {}\n')
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { typecheck: 'root-only-check' } }))
  for (const root of roots) {
    fs.mkdirSync(path.join(cwd, root, 'src'), { recursive: true })
    fs.writeFileSync(path.join(cwd, root, 'Cargo.toml'), '[package]\nname="nested_fixture"\nversion="0.1.0"\nedition="2021"\n')
    fs.writeFileSync(path.join(cwd, root, 'src/lib.rs'), 'pub fn broken() -> u32 { "wrong" }\n')
  }
  const host = createTerminalExecutionFixture({ projectRoot: cwd })
  cleanups.push(() => { host.dispose(); fs.rmSync(cwd, { recursive: true, force: true }) })
  const calls: Parameters<Run>[0][] = []
  const run: Run = async input => {
    calls.push(input)
    const root = input.cwd!
    const target = { src_path: path.join(root, 'src/lib.rs') }
    const packageId = `fixture:${root}`
    const stdout = input.command === metadata ? JSON.stringify({
      workspace_root: root, workspace_members: [packageId],
      packages: [{ id: packageId, manifest_path: path.join(root, 'Cargo.toml'), targets: [target] }],
    }) : input.command === clippy ? JSON.stringify({
      reason: 'compiler-message', package_id: packageId, manifest_path: path.join(root, 'Cargo.toml'), target,
      message: { level: 'error', code: { code: 'E0308' }, message: 'mismatched types',
        spans: [{ file_name: 'src/lib.rs', line_start: 1, column_start: 26, line_end: 1, column_end: 33, is_primary: true }] },
    }) : ''
    const exitCode = input.command === clippy ? 101 : 0
    return [{ type: 'json', value: { command: input.command, startingCwd: root, stdout, exitCode,
      executionStatus: { version: 1, kind: 'exited', exitCode, source: 'host' } } }]
  }
  const invoke = async (files = roots.map(root => `${root}/src/lib.rs`), options: {
    configured?: FileChangeHook[]; runCommand?: Run; auto?: boolean; fileSystem?: CodebuffFileSystem
  } = {}) => {
    const out = await runFileChangeHooks({ cwd, files, runCommand: options.runCommand ?? run, executionContext: host.context,
      ...(options.fileSystem ? { fileSystem: options.fileSystem } : {}),
      capturedConfiguration: { autoFileChangeHooks: options.auto ?? true, fileChangeHooks: options.configured ?? [] } })
    return runFileChangeHooksParams.outputSchema.parse(JSON.parse(JSON.stringify(out)))[0].value
  }
  return { cwd, calls, invoke, run }
}

describe('changed-source nested Cargo ownership', () => {
  test('routes nested Rust to its manifest, not repository Bun commands or a same-named root source', async () => {
    const f = fixture()
    const rows = await f.invoke()
    expect(rows).toHaveLength(3)
    expect(f.calls.every(call => call.cwd === path.join(f.cwd, 'packages/nested-crate'))).toBe(true)
    expect(f.calls.filter(call => call.command === metadata)).toHaveLength(1)
    const row = rows.find(row => 'command' in row && row.command === clippy)
    expect(row).toMatchObject({ validationRoot: 'packages/nested-crate', validationRootIdentity: {
      dev: expect.any(String), ino: expect.any(String),
    }, diagnostics: [{ file: 'packages/nested-crate/src/lib.rs',
      pathProvenance: { basis: 'host-cargo-json', sourceRoot: '' } }] })
    expect(f.calls.some(call => call.command.includes('typecheck'))).toBe(false)
  })

  test('does not also schedule repository Cargo checks for nested-only Rust changes', async () => {
    const f = fixture()
    fs.writeFileSync(path.join(f.cwd, 'Cargo.toml'), '[package]\nname="repository_root"\nversion="0.1.0"\n')
    const rows = await f.invoke()
    expect(rows).toHaveLength(3)
    expect(f.calls.every(call => call.cwd !== f.cwd)).toBe(true)
  })

  test('deduplicates a package and keeps two owning packages distinct', async () => {
    const f = fixture(['crates/a', 'crates/b'])
    const rows = await f.invoke(['crates/a/src/lib.rs', 'crates/a/src/other.rs', 'crates/b/src/lib.rs'])
    expect(rows).toHaveLength(6)
    expect(f.calls.filter(call => call.command === metadata)).toHaveLength(2)
    expect(rows.filter(row => 'command' in row && row.command === clippy).map(row => 'validationRoot' in row && row.validationRoot))
      .toEqual(['crates/a', 'crates/b'])
  })

  test('configured scoped lookalikes retain no relative-origin authority', async () => {
    const f = fixture()
    const rows = await f.invoke(undefined, { configured: [{ name: 'cargo clippy', command: clippy,
      filePattern: '**/*.rs', root: 'packages/nested-crate' }] })
    const row = rows.find(row => 'command' in row && row.command === clippy)
    expect(row).toBeDefined()
    expect(row && 'diagnostics' in row && row.diagnostics?.[0]?.pathProvenance).toBeUndefined()
    expect(f.calls.filter(call => call.command === metadata)).toHaveLength(0)
  })

  test('a literal root containing glob syntax cannot select a sibling package', async () => {
    const f = fixture(['crates/[selected]', 'crates/s'])
    const rows = await f.invoke(['crates/[selected]/src/lib.rs'])
    expect(rows).toHaveLength(3)
    expect(f.calls.every(call => call.cwd === path.join(f.cwd, 'crates/[selected]'))).toBe(true)
    expect(rows.every(row => 'validationRoot' in row && row.validationRoot === 'crates/[selected]')).toBe(true)
  })

  test('nested discovery is invocation-local rather than a stale repository snapshot hint', async () => {
    const f = fixture()
    await f.invoke()
    fs.mkdirSync(path.join(f.cwd, 'crates/new/src'), { recursive: true })
    fs.writeFileSync(path.join(f.cwd, 'crates/new/Cargo.toml'), '[package]\nname="newly_added"\nversion="0.1.0"\n')
    fs.writeFileSync(path.join(f.cwd, 'crates/new/src/lib.rs'), 'pub fn new_source() {}\n')
    f.calls.length = 0
    const rows = await f.invoke(['crates/new/src/lib.rs'])
    expect(rows).toHaveLength(3)
    expect(f.calls.every(call => call.cwd === path.join(f.cwd, 'crates/new'))).toBe(true)
  })

  test('retains deterministic, disjoint changed-file ownership even for a package below another package', async () => {
    const f = fixture(['crates/a', 'crates/a/child'])
    const files = ['crates/a/child/src/lib.rs', 'crates/a/src/lib.rs', 'crates/a/child/src/lib.rs']
    const owners = await discoverCargoHookOwners({ cwd: f.cwd, files })
    expect(owners.map(owner => [owner.root, owner.files])).toEqual([
      ['crates/a', ['crates/a/src/lib.rs']], ['crates/a/child', ['crates/a/child/src/lib.rs']],
    ])
  })

  test.each(['member-first', 'member-last', 'bare', 'sibling', 'duplicate-id', 'duplicate-manifest',
    'shared-target', 'wrong-member', 'wrong-package', 'second-primary', 'absolute-sibling', 'shadow',
    'stale-workspace', 'stale-source', 'legacy-compiler'] as const)(
    'workspace compiler origin requires one observed owner and one source: %s', async mode => {
      const root = 'crates/member'
      const f = fixture([root, 'crates/sibling'])
      const manifest = path.join(f.cwd, 'Cargo.toml')
      fs.writeFileSync(manifest, '[workspace]\nmembers=["crates/member", "crates/sibling"]\n')
      const file = `${root}/src/lib.rs`
      const sibling = 'crates/sibling/src/lib.rs'
      if (mode === 'shadow') {
        fs.mkdirSync(path.join(f.cwd, root, root, 'src'), { recursive: true })
        fs.writeFileSync(path.join(f.cwd, root, file), 'pub fn shadow() {}\n')
      }
      const rows = await f.invoke([file], { runCommand: async input => {
        const out = await f.run(input)
        if (input.command !== metadata && input.command !== clippy) return out
        const value = out[0].value
        const data = JSON.parse('stdout' in value ? value.stdout! : '')
        if (input.command === metadata) {
          const member = data.packages[0]
          const other = { id: mode === 'duplicate-id' ? member.id : 'sibling',
            manifest_path: mode === 'duplicate-manifest' ? member.manifest_path : path.join(f.cwd, 'crates/sibling/Cargo.toml'),
            targets: mode === 'shared-target' ? member.targets : [{ src_path: path.join(f.cwd, sibling) }] }
          data.workspace_root = f.cwd
          data.workspace_members = [other.id, mode === 'wrong-member' ? 'missing' : member.id]
          data.packages = mode === 'member-first' ? [member, other] : [other, member]
          if (mode === 'stale-workspace') fs.appendFileSync(manifest, '# changed\n')
        } else {
          if (mode === 'legacy-compiler') delete value.executionStatus
          if (mode === 'wrong-package') data.package_id = 'sibling'
          if (mode === 'stale-source') fs.appendFileSync(path.join(f.cwd, file), '// changed\n')
          const primary = data.message.spans[0]
          primary.file_name = mode === 'bare' ? 'src/lib.rs' : mode === 'sibling' ? sibling
            : mode === 'absolute-sibling' ? path.join(f.cwd, sibling) : file
          if (mode === 'second-primary') data.message.spans.push({ ...primary, file_name: sibling })
        }
        return [{ type: 'json', value: { ...value, stdout: JSON.stringify(data) } }]
      } })
      const row = rows.find(item => 'command' in item && item.command === clippy)
      expect(f.calls.filter(call => call.command === metadata)).toHaveLength(1)
      expect(f.calls.every(call => call.cwd === path.join(f.cwd, root))).toBe(true)
      expect(row).toMatchObject({ validationRoot: root, exitCode: 101 })
      if (!row || !('diagnostics' in row)) throw new Error('Expected a compiler diagnostic')
      expect(row.diagnostics).toHaveLength(1)
      if (mode === 'member-first' || mode === 'member-last') {
        expect(row.diagnostics?.[0]).toMatchObject({ file, pathProvenance: { basis: 'host-cargo-json' } })
      } else expect(row.diagnostics?.[0]?.pathProvenance).toBeUndefined()
    },
  )

  test('ancestor-workspace metadata keeps nested compiler JSON display-only', async () => {
    const f = fixture()
    const rows = await f.invoke(undefined, { runCommand: async input => {
      const out = await f.run(input)
      if (input.command !== metadata) return out
      const value = out[0].value as { stdout: string }
      const data = JSON.parse(value.stdout)
      data.workspace_root = f.cwd
      return [{ type: 'json', value: { ...out[0].value, stdout: JSON.stringify(data) } }]
    } })
    const clippyRow = rows.find(row => 'command' in row && row.command === clippy)
    expect(clippyRow).toMatchObject({ exitCode: 101, diagnostics: [{ file: 'src/lib.rs' }] })
    expect(clippyRow && 'diagnostics' in clippyRow && clippyRow.diagnostics?.[0]?.pathProvenance).toBeUndefined()
  })

  test('root and nested owners both execute when each has changed Rust sources', async () => {
    const f = fixture()
    fs.writeFileSync(path.join(f.cwd, 'Cargo.toml'), '[package]\nname="root"\nversion="0.1.0"\n')
    const rows = await f.invoke(['src/lib.rs', 'packages/nested-crate/src/lib.rs'])
    expect(rows).toHaveLength(6)
    expect(f.calls.filter(call => call.command === metadata)).toHaveLength(2)
    expect(f.calls.some(call => call.cwd === f.cwd)).toBe(true)
    expect(f.calls.some(call => call.cwd === path.join(f.cwd, 'packages/nested-crate'))).toBe(true)
  })

  test.each(['oversized', 'directory', 'manifest-symlink', 'root-symlink'] as const)(
    'does not fall back to a parent manifest when the nearest owner is %s', async mode => {
      const f = fixture()
      fs.writeFileSync(path.join(f.cwd, 'Cargo.toml'), '[package]\nname="parent"\nversion="0.1.0"\n')
      const nested = path.join(f.cwd, 'packages/nested-crate')
      const manifest = path.join(nested, 'Cargo.toml')
      if (mode === 'oversized') fs.writeFileSync(manifest, ' '.repeat(512_001))
      if (mode === 'directory') { fs.unlinkSync(manifest); fs.mkdirSync(manifest) }
      if (mode === 'manifest-symlink') { fs.unlinkSync(manifest); fs.symlinkSync(path.join(f.cwd, 'Cargo.toml'), manifest) }
      if (mode === 'root-symlink') { fs.renameSync(nested, `${nested}-moved`); fs.symlinkSync(`${nested}-moved`, nested) }
      expect(await f.invoke()).toMatchObject([{ validationStatus: 'hooks_unavailable', executionRefusal: { reason: 'unavailable' } }])
      expect(f.calls).toHaveLength(0)
    },
  )

  test.each(['files', 'depth', 'roots', 'directories'] as const)('refuses %s budget exhaustion before executing a partial selection', async mode => {
    const roots = mode === 'roots' ? Array.from({ length: 17 }, (_, i) => `crate${i}`)
      : mode === 'directories' ? Array.from({ length: 16 }, (_, i) => `crate${i}`) : ['packages/nested-crate']
    const f = fixture(roots)
    const files = mode === 'files' ? Array.from({ length: 65 }, (_, i) => `${roots[0]}/src/file${i}.rs`)
      : mode === 'depth' ? [`${'deep/'.repeat(33)}lib.rs`]
      : mode === 'directories' ? roots.map(root => `${root}/${'deep/'.repeat(20)}lib.rs`)
      : roots.map(root => `${root}/src/lib.rs`)
    expect(await f.invoke(files)).toMatchObject([{ validationStatus: 'hooks_unavailable' }])
    expect(f.calls).toHaveLength(0)
  })

  test('does not bypass a virtual or mismatched filesystem adapter to discover host hooks', async () => {
    const f = fixture()
    const fileSystem: CodebuffFileSystem = { ...fs.promises, readFile: (async (file: any, options: any) => {
      const value = await fs.promises.readFile(file, options)
      return String(file).endsWith('/Cargo.toml') ? String(value).replace('nested_fixture', 'forged_fixture') : value
    }) as typeof fs.promises.readFile }
    const rows = await f.invoke(undefined, { fileSystem })
    expect(f.calls).toHaveLength(0)
    expect(rows).toMatchObject([{ validationStatus: 'hooks_unavailable' }])
  })

  test('supports the actual registered Node filesystem without substituting a custom view', async () => {
    const f = fixture()
    const rows = await f.invoke(undefined, { fileSystem: createNodeFileSystem() })
    expect(rows).toHaveLength(3)
    expect(f.calls.some(call => call.command === metadata)).toBe(true)
  })

  test('refuses an adapter without no-follow observations instead of silently using host reads', async () => {
    const f = fixture()
    const fileSystem: CodebuffFileSystem = { ...fs.promises, lstat: undefined }
    expect(await f.invoke(undefined, { fileSystem })).toMatchObject([{ validationStatus: 'hooks_unavailable' }])
    expect(f.calls).toHaveLength(0)
  })

  test('refuses a byte-identical root replacement made after discovery but before queued work', async () => {
    const f = fixture(['crates/a', 'crates/b'])
    const a = path.join(f.cwd, 'crates/a')
    let replaced = false
    const original = fs.promises.open
    const open = spyOn(fs.promises, 'open').mockImplementation((async (...args: Parameters<typeof original>) => {
      const value = await original(...args)
      if (!replaced && String(args[0]) === path.join(f.cwd, 'crates/b/Cargo.toml')) {
        replaced = true
        fs.renameSync(a, `${a}-old`)
        fs.cpSync(`${a}-old`, a, { recursive: true })
      }
      return value
    }) as typeof original)
    const rows = await f.invoke()
    open.mockRestore()
    expect(replaced).toBe(true)
    expect(rows).toMatchObject([{ validationStatus: 'hooks_unavailable' }])
    expect(f.calls).toHaveLength(0)
  })

  test.each(['fifo', 'growth'] as const)('bounded no-follow discovery refuses a %s swap before reading bytes', async mode => {
    const f = fixture()
    const manifest = path.join(f.cwd, 'packages/nested-crate/Cargo.toml')
    const original = fs.promises.open
    let swapped = false
    let readBytes = 0
    const open = spyOn(fs.promises, 'open').mockImplementation((async (...args: Parameters<typeof original>) => {
      if (!swapped && String(args[0]) === manifest) {
        swapped = true
        fs.unlinkSync(manifest)
        if (mode === 'fifo') {
          const result = spawnSync('mkfifo', [manifest])
          expect(result.status).toBe(0)
        } else fs.writeFileSync(manifest, Buffer.alloc(2 * 1024 ** 2))
      }
      const handle = await original(...args)
      const read = handle.read.bind(handle)
      handle.read = (async (...readArgs: any[]) => {
        const result = await (read as any)(...readArgs)
        readBytes += result.bytesRead
        return result
      }) as typeof handle.read
      return handle
    }) as typeof original)
    const rows = await f.invoke()
    open.mockRestore()
    expect(swapped).toBe(true)
    expect(rows).toMatchObject([{ validationStatus: 'hooks_unavailable' }])
    expect(f.calls).toHaveLength(0)
    expect(readBytes).toBe(0)
  }, 2_000)

  test('bounded descriptor reads observe cancellation between chunks and close the manifest', async () => {
    const f = fixture()
    const manifest = path.join(f.cwd, 'packages/nested-crate/Cargo.toml')
    fs.writeFileSync(manifest, ' '.repeat(200_000))
    const controller = new AbortController()
    const original = fs.promises.open
    let reads = 0
    let closes = 0
    const open = spyOn(fs.promises, 'open').mockImplementation((async (...args: Parameters<typeof original>) => {
      const handle = await original(...args)
      const read = handle.read.bind(handle)
      const close = handle.close.bind(handle)
      handle.read = (async (...readArgs: any[]) => {
        const result = await (read as any)(...readArgs)
        reads++
        controller.abort(new Error('owned read cancelled'))
        return result
      }) as typeof handle.read
      handle.close = async () => { closes++; await close() }
      return handle
    }) as typeof original)
    await expect(discoverCargoHookOwners({ cwd: f.cwd, files: ['packages/nested-crate/src/lib.rs'], signal: controller.signal }))
      .rejects.toThrow('owned read cancelled')
    open.mockRestore()
    expect(reads).toBe(1)
    expect(closes).toBe(1)
  })

  test('a nearer manifest appearing after metadata blocks the compiler rather than reusing parent ownership', async () => {
    const f = fixture()
    const rows = await f.invoke(undefined, { runCommand: async input => {
      const out = await f.run(input)
      if (input.command === metadata) fs.writeFileSync(path.join(input.cwd!, 'src/Cargo.toml'), '[package]\nname="new_owner"\n')
      return out
    } })
    expect(f.calls.some(call => call.command === clippy)).toBe(false)
    expect(rows.find(row => 'command' in row && row.command === clippy)).toMatchObject({ executionRefusal: { reason: 'stale-authority' } })
  })

  test('disabled inference launches nothing for a nested manifest', async () => {
    const f = fixture()
    expect(await f.invoke(undefined, { auto: false })).toMatchObject([{ validationStatus: 'no_hooks_configured' }])
    expect(f.calls).toHaveLength(0)
  })
})
