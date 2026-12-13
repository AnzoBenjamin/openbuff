import { Database } from 'bun:sqlite'
import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createWorkspaceSelectionAttachment } from '../source-selection'
import { openWorkspaceReviewQueue } from '../workspace-review-queue'

const owners: string[] = []
afterEach(() => { for (const owner of owners.splice(0)) rmSync(owner, { recursive: true, force: true }) })
function fixture() {
  const owner = mkdtempSync(path.join(tmpdir(), 'openbuff-review-queue-'))
  owners.push(owner)
  const root = path.join(owner, 'worktree'), profile = path.join(owner, 'profile')
  mkdirSync(root)
  mkdirSync(profile)
  const scope = { root, profile, chatId: 'original' }
  const attachment = createWorkspaceSelectionAttachment({
    kind: 'changes', root, path: 'example.ts', startLine: 2, endLine: 5,
    revision: 'frozen', truncated: false, text: '-old\r\n+new café\r\n',
  }, 'capture', { noteId: crypto.randomUUID(), revision: 'frozen', root })!
  const item = { id: crypto.randomUUID(), content: '  retained prompt\n', agentMode: 'PLAN' as const,
    attachments: [attachment], compactionPlanSession: 'link' }
  return { owner, scope, item }
}

const killChild = (child: ReturnType<typeof Bun.spawn>) =>
  process.platform === 'win32' ? child.kill() : child.kill('SIGKILL')

test('crash after queue admission recovers exact bytes without an exit flush', async () => {
  const { scope, item } = fixture()
  const script = `
    const { openWorkspaceReviewQueue } = await import(process.argv[1]);
    openWorkspaceReviewQueue(JSON.parse(process.argv[2])).replace([JSON.parse(process.argv[3])]);
    console.log('admitted');
    setInterval(() => {}, 1000);
  `
  const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', script,
    path.resolve(import.meta.dir, '../workspace-review-queue.ts'), JSON.stringify(scope), JSON.stringify(item)],
    { stdout: 'pipe', stderr: 'pipe' })
  try {
    const reader = child.stdout.getReader()
    let output = ''
    while (!output.includes('admitted')) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error(await new Response(child.stderr).text())
      output += new TextDecoder().decode(chunk.value)
    }
    reader.releaseLock()
    killChild(child)
    expect(await child.exited).not.toBe(0)
  } finally {
    if (child.exitCode === null) { killChild(child); await child.exited }
  }
  const restarted = openWorkspaceReviewQueue(scope)
  expect(restarted.entries).toEqual([item])
  expect(openWorkspaceReviewQueue({ ...scope, chatId: 'other' }).entries).toEqual([])
  expect(openWorkspaceReviewQueue({ ...scope, profile: `${scope.profile}-2` }).entries).toEqual([])
  expect(existsSync(`${scope.profile}-2`)).toBe(false)
  const state = path.join(scope.profile, 'state', 'review-queue')
  const record = path.join(state, readdirSync(state)[0]!)
  if (process.platform !== 'win32') {
    expect(statSync(state).mode & 0o777).toBe(0o700)
    expect(statSync(record).mode & 0o777).toBe(0o600)
  }
  renameSync(scope.root, scope.root + '-previous')
  mkdirSync(scope.root)
  expect(openWorkspaceReviewQueue(scope).entries).toEqual([])
  expect(() => restarted.replace([])).toThrow()
})

test('refuses invalid, excessive or stale writes and preserves the prior queue', () => {
  const { scope, item } = fixture()
  const first = openWorkspaceReviewQueue(scope), stale = openWorkspaceReviewQueue(scope)
  first.replace([item])
  expect(() => stale.replace([{ ...item, content: 'other' }])).toThrow()
  for (const update of [
    [item, item], [{ ...item, content: 'API_KEY=do-not-persist' }],
    [{ ...item, attachments: [] }], [{ ...item, compactionPlanSession: '../different' }],
    [{ ...item, attachments: [{ ...item.attachments[0]!, content: 'changed' }] }],
    Array.from({ length: 33 }, () => ({ ...item, id: crypto.randomUUID() })),
  ]) expect(() => first.replace(update)).toThrow()
  expect(openWorkspaceReviewQueue(scope).entries).toEqual([item])
  first.replace([])
  expect(openWorkspaceReviewQueue(scope).entries).toEqual([])
})

test('recovery refuses an altered capture even with a matching record checksum and leaves it untouched', () => {
  const { scope, item } = fixture()
  openWorkspaceReviewQueue(scope).replace([item])
  const state = path.join(scope.profile, 'state', 'review-queue')
  const db = new Database(path.join(state, readdirSync(state)[0]!))
  try {
    const read = () => db.query('SELECT CAST(payload AS TEXT) AS text FROM queues').get() as { text: string }
    const original = read().text
    const altered = original.replace('new café', 'old café')
    expect(altered).not.toBe(original)
    const digest = createHash('sha256').update(altered).digest('hex')
    db.query('UPDATE queues SET payload = ?, digest = ?').run(Buffer.from(altered), digest)
    expect(() => openWorkspaceReviewQueue(scope)).toThrow()
    expect(read().text).toBe(altered)
  } finally { db.close() }
})

test('rejects state inside a worktree or redirected into it', () => {
  const { scope, item } = fixture()
  const redirected = path.join(scope.profile, 'state')
  symlinkSync(scope.root, redirected, 'junction')
  for (const profile of [scope.profile, scope.root]) {
    expect(() => openWorkspaceReviewQueue({ ...scope, profile }).replace([item])).toThrow()
  }
  expect(readdirSync(scope.root)).toEqual([])
})
