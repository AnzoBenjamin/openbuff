import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile, rm, chmod, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createEditorPersistence } from '../src/editor/editor-persistence'
import { EditorBuffer } from '../src/editor/editor-buffer'
import { EditorLifecycle } from '../src/editor/editor-lifecycle'
import { createLocalWorkspaceFiles } from '../src/workspace/workspace-files'
import { readWorkspaceLineWindow } from '../src/workspace/workspace-lines'
import { createScopedWorkspaceFiles } from '../src/workspace/workspace-scope'
import { searchWorkspace } from '../src/workspace/workspace-search'
import { prepareProjectReplacement } from '../src/editor/editor-project-edits'
import { EditorTabs } from '../src/editor/editor-tabs'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
function requireFact(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

/** Host execution, never platform simulation. Every named check is required. */
export async function verifyEditorPlatform(evidence: string) {
  const expectedPlatform = process.env.OPENBUFF_EDITOR_EXPECT_PLATFORM
  if (expectedPlatform && process.platform !== expectedPlatform) {
    throw new Error(`Expected platform ${expectedPlatform}, running on ${process.platform}`)
  }
  const temporary = await realpath(await mkdtemp(path.join(tmpdir(), 'openbuff-editor-platform-')))
  const root = path.join(temporary, 'project'), state = path.join(temporary, 'private')
  const checks: string[] = []
  const persistence = createEditorPersistence(root, state)
  const started = performance.now()
  let child: ReturnType<typeof Bun.spawn> | undefined
  const killChild = () => {
    if (!child) return
    if (process.platform === 'win32') child.kill()
    else child.kill('SIGKILL')
  }
  let error: string | undefined
  try {
    await mkdir(root, { mode: 0o700 })
    await mkdir(path.join(root, 'src'), { mode: 0o700 })
    const name = 'src/space 界.ts', original = '\ufeffalpha\r\nβeta 🙂\r\nlast\n'
    await writeFile(path.join(root, name), original, { mode: 0o640 })
    const files = createLocalWorkspaceFiles(root)
    const listing = await files.listDirectory('src')
    requireFact(listing.entries.some(entry => entry.path === name), 'Unicode directory entry missing')
    const capture = await files.readFile(name)
    requireFact(capture.text === original && !capture.truncated, 'Read must preserve BOM/CRLF/Unicode')
    const window = await readWorkspaceLineWindow(files, name, 2)
    requireFact(window.startLine === 2 && window.text.startsWith('βeta 🙂'), 'Ranged line lookup lost coordinates')
    checks.push('directory-unicode-exact-read-and-ranges')

    await writeFile(path.join(root, '.gitignore'), 'ignored/\n')
    await mkdir(path.join(root, 'ignored'))
    await writeFile(path.join(root, 'ignored', 'hidden.ts'), 'alpha')
    const scoped = createScopedWorkspaceFiles(files)
    requireFact(!(await scoped.listDirectory('')).entries.some(entry => entry.name === 'ignored'), 'Ignore scope leaked directory')
    const results = await searchWorkspace(scoped, 'βeta', { kind: 'text' })
    requireFact(!results.limited && results.matches.some(hit => hit.path === name && hit.line === 2), 'Streaming search did not cover complete file')
    checks.push('shared-ignore-and-streaming-search')

    await persistence.initializeRecovery()
    const buffer = new EditorBuffer({ path: name, text: original, baseHash: hash(original) })
    requireFact(buffer.insert('local '), 'Buffer edit refused')
    persistence.enqueueRecovery(buffer.snapshot())
    requireFact((await persistence.listRecovery()).some(record => record.path === name && record.text.startsWith('local ')), 'Durable edit missing')
    const saved = await persistence.save({ path: name, beforeHash: hash(original), text: buffer.snapshot().text })
    requireFact(saved.status === 'saved', `Guarded save failed: ${JSON.stringify(saved)}`)
    requireFact(await readFile(path.join(root, name), 'utf8') === buffer.snapshot().text, 'Saved bytes differ')
    requireFact((await persistence.save({ path: name, beforeHash: hash(original), text: 'stale' })).status === 'conflict', 'Stale save accepted')
    checks.push('durable-recovery-and-exact-cas-save')

    const tabs = new EditorTabs()
    tabs.open(await files.readFile(name))
    const lifecycle = new EditorLifecycle(persistence)
    const replacement = await prepareProjectReplacement({ files: scoped, tabs, query: 'βeta', replacement: 'changed', recovery: { lifecycle, persistence } })
    requireFact(replacement.ok, `Project replacement failed: ${JSON.stringify(replacement)}`)
    const applied = await replacement.preview.apply()
    requireFact(applied.ok && tabs.entries.get(name)!.buffer.snapshot().dirty, `Replacement must produce dirty owned buffers: ${JSON.stringify(applied)}`)
    requireFact((await persistence.listRecovery()).some(record => record.path === name && record.text.includes('changed')), 'Replacement was not journaled before acknowledgment')
    requireFact(tabs.entries.get(name)!.buffer.undo(), 'Project replacement undo missing')
    checks.push('project-replacement-and-buffer-undo')

    requireFact((await persistence.createFile({ path: 'new.ts', text: 'created\r\n' })).status === 'saved', 'Create failed')
    requireFact((await persistence.createFile({ path: 'new.ts', text: 'clobber' })).status === 'conflict', 'Create clobbered existing path')
    requireFact((await persistence.moveFile({ path: 'new.ts', destination: 'moved.ts', beforeHash: hash('created\r\n') })).status === 'saved', 'Move failed')
    requireFact((await persistence.deleteFile({ path: 'moved.ts', beforeHash: hash('created\r\n') })).status === 'saved', 'Delete failed')
    checks.push('guarded-create-move-delete')

    const recoveredText = 'acknowledged before abrupt termination'
    const snapshot = { path: name, baseHash: hash(original), baseText: original, text: recoveredText, version: 4, dirty: true }
    const sourceModule = path.resolve(import.meta.dir, '../src/editor/editor-persistence.ts')
    child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', `
      const { createEditorPersistence } = await import(process.argv[1]);
      const p = createEditorPersistence(process.argv[2], process.argv[3]);
      await p.initializeRecovery(); p.enqueueRecovery(JSON.parse(process.argv[4]));
      console.log('durable'); setInterval(() => {}, 1000);
    `, sourceModule, root, state, JSON.stringify(snapshot)], { stdout: 'pipe', stderr: 'pipe' })
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader()
    let output = ''
    const timeout = setTimeout(killChild, 15_000)
    try {
      while (!output.includes('durable')) {
        const part = await reader.read()
        requireFact(!part.done, 'Recovery child exited before acknowledgement')
        output += new TextDecoder().decode(part.value)
      }
      reader.releaseLock()
      killChild(); await child.exited
    } finally { clearTimeout(timeout) }
    requireFact((await persistence.listRecovery()).some(record => record.text === recoveredText), 'Acknowledged edit lost after abrupt termination')
    checks.push('abrupt-termination-restart-without-replay')

    // Permissions are enforced by the selected host adapter. Never use chmod as
    // Windows ACL evidence; that platform's adapter verifies its security descriptor.
    if (process.platform !== 'win32') {
      await chmod(path.join(root, name), 0o640)
      requireFact((await persistence.save({ path: name, beforeHash: hash(buffer.snapshot().text), text: 'preserved mode' })).status === 'saved', 'Mode-preserving save failed')
      const { stat } = await import('node:fs/promises')
      requireFact(((await stat(path.join(root, name))).mode & 0o777) === 0o640, 'Save lost mode')
      checks.push('posix-mode-preservation')
    }
  } catch (cause) {
    error = cause instanceof Error ? cause.stack ?? cause.message : String(cause)
  } finally {
    if (child && child.exitCode === null) { killChild(); await child.exited }
    await persistence.dispose()
    await rm(temporary, { recursive: true, force: true })
  }
  const receipt = { schema: 1, platform: process.platform, arch: process.arch, bun: Bun.version,
    passed: !error, checks, elapsedMs: performance.now() - started, error: error ?? null }
  await mkdir(path.dirname(path.resolve(evidence)), { recursive: true })
  await writeFile(evidence, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  if (error) throw new Error(error)
  console.log(JSON.stringify(receipt))
}
if (import.meta.main) {
  const output = process.argv[2] ?? process.env.OPENBUFF_EDITOR_PLATFORM_EVIDENCE
  if (!output) throw new Error('Usage: set OPENBUFF_EDITOR_PLATFORM_EVIDENCE to a new evidence JSON path')
  await verifyEditorPlatform(output)
}
