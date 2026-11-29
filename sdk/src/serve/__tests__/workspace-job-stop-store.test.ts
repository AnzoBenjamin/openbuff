import { afterEach, beforeEach, expect, test as bunTest } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  openWorkspaceJobStopStore,
  type StoredWorkspaceJobStop,
} from '../workspace-job-stop-store'

const test = bunTest.skipIf(typeof process.geteuid !== 'function')
const unavailable = 'Workspace job stop store is unavailable'
let directory: string
let file: string

beforeEach(() => {
  directory = mkdtempSync(join(realpathSync(tmpdir()), 'openbuff-job-stops-'))
  file = join(directory, 'serve.sock.job-stops.json')
})

afterEach(() => {
  rmSync(directory, { force: true, recursive: true })
})

function requested(requestId = 'stop-1'): StoredWorkspaceJobStop {
  return {
    scope: 'a'.repeat(64),
    sessionId: 'session-1',
    receipt: {
      requestId,
      jobId: 'job-1',
      generation: 'b6189364-b827-4d04-a58f-9234c4ff8da0',
      status: 'requested',
      requestedAt: 1,
      updatedAt: 1,
    },
  }
}

test('recovers exact scope/session/request keys and retries without rewriting', () => {
  const store = openWorkspaceJobStopStore(file)
  const first = { ...requested('tail'), sessionId: 'session:part' }
  const records = [
    first,
    { ...requested('part:tail'), sessionId: 'session' },
    { ...first, sessionId: 'other-session' },
    { ...first, scope: 'b'.repeat(64) },
  ]
  expect(store.read()).toEqual([])
  expect(readdirSync(directory)).toEqual([])
  for (const record of records) expect(store.put(record)).toBe('ok')
  const before = lstatSync(file, { bigint: true })
  const reopened = openWorkspaceJobStopStore(file)
  expect(reopened.read()).toEqual(records)
  expect(reopened.put(structuredClone(first))).toBe('ok')
  const after = lstatSync(file, { bigint: true })
  expect(after.ino).toBe(before.ino)
  expect(after.mtimeNs).toBe(before.mtimeNs)
  expect(after.mode & 0o7777n).toBe(0o600n)
  expect(after.nlink).toBe(1n)
  expect(readdirSync(directory)).toEqual(['serve.sock.job-stops.json'])
})

test('binds the stop target and keeps terminal receipts immutable', () => {
  const store = openWorkspaceJobStopStore(file)
  const first = requested()
  expect(store.put(first)).toBe('ok')
  for (const change of [
    { generation: 'c6189364-b827-4d04-a58f-9234c4ff8da0' },
    { jobId: 'other-job' },
    { requestedAt: 2, updatedAt: 2 },
  ]) {
    expect(() =>
      store.put({ ...first, receipt: { ...first.receipt, ...change } }),
    ).toThrow()
  }
  const terminal: StoredWorkspaceJobStop = {
    ...first,
    receipt: {
      ...first.receipt,
      status: 'unconfirmed',
      updatedAt: 2,
      state: 'lost',
    },
  }
  expect(store.put(terminal)).toBe('ok')
  const reopened = openWorkspaceJobStopStore(file)
  expect(reopened.put(terminal)).toBe('ok')
  expect(() => reopened.put(first)).toThrow()
  expect(() =>
    reopened.put({
      ...terminal,
      receipt: { ...terminal.receipt, status: 'confirmed', updatedAt: 3 },
    }),
  ).toThrow()
  first.receipt.jobId = 'mutated-input'
  terminal.receipt.state = 'running'
  reopened.read()[0]!.receipt.state = 'queued'
  expect(reopened.read()[0]?.receipt).toMatchObject({
    jobId: 'job-1',
    status: 'unconfirmed',
    state: 'lost',
  })
  expect(() =>
    reopened.put({ ...requested('other'), scope: 'A'.repeat(64) }),
  ).toThrow()
})

test('reserves room to settle pending requests and evicts only the oldest terminal receipt', () => {
  const store = openWorkspaceJobStopStore(file)
  const early = requested('early')
  const later = requested('later')
  const blocked = requested('new')
  const fill = (id: number) => requested(`fill-${id}`)
  expect(store.put(early)).toBe('ok')
  expect(store.put(later)).toBe('ok')
  for (let i = 0; i < 254; i++) expect(store.put(fill(i))).toBe('ok')
  const full = readFileSync(file)
  expect(store.put(blocked)).toBe('full')
  expect(store.put(early)).toBe('ok')
  expect(readFileSync(file)).toEqual(full)
  // The first-inserted entry settled more recently; evict by terminal age.
  expect(
    store.put({
      ...early,
      receipt: {
        ...early.receipt,
        status: 'not-running',
        updatedAt: Number.MAX_SAFE_INTEGER,
        state: 'completed',
      },
    }),
  ).toBe('ok')
  expect(
    store.put({
      ...later,
      receipt: { ...later.receipt, status: 'confirmed', updatedAt: 2 },
    }),
  ).toBe('ok')
  const reopened = openWorkspaceJobStopStore(file)
  expect(reopened.put(blocked)).toBe('ok')
  const rows = reopened.read()
  expect(rows).toHaveLength(256)
  expect(rows.some(({ receipt }) => receipt.requestId === 'later')).toBe(false)
  expect(rows.some(({ receipt }) => receipt.requestId === 'early')).toBe(true)
  expect(
    rows.filter(({ receipt }) => receipt.status === 'requested'),
  ).toHaveLength(255)
  expect(openWorkspaceJobStopStore(file).read()).toEqual(rows)
})

test.each([
  ['broken JSON', () => '{private-contents'],
  ['invalid UTF-8', () => Buffer.from([0xc0, 0xaf])],
  ['duplicate field', (text: string) => '{"version":2,' + text.slice(1)],
  [
    'duplicate key',
    () => JSON.stringify({ version: 1, records: [requested(), requested()] }),
  ],
  [
    'invalid receipt',
    (text: string) => text.replace('"requested"', '"pending"'),
  ],
  [
    'over count',
    () =>
      JSON.stringify({
        version: 1,
        records: Array.from({ length: 257 }, (_, i) => requested(`stop-${i}`)),
      }),
  ],
  ['over bytes', () => Buffer.alloc(256 * 1024 + 1, 0x20)],
] as const)(
  'refuses corrupt files without changing them: %s',
  (_case, damage) => {
    openWorkspaceJobStopStore(file).put(requested())
    writeFileSync(file, damage(readFileSync(file, 'utf8')))
    const before = readFileSync(file)
    expect(() => openWorkspaceJobStopStore(file)).toThrow(unavailable)
    expect(readFileSync(file)).toEqual(before)
  },
)

test.each([
  [
    'symlink',
    () => {
      renameSync(file, `${file}.target`)
      symlinkSync(`${file}.target`, file)
    },
  ],
  ['hardlink', () => linkSync(file, `${file}.alias`)],
  ['shared file', () => chmodSync(file, 0o644)],
  [
    'directory',
    () => {
      unlinkSync(file)
      mkdirSync(file, { mode: 0o700 })
    },
  ],
  [
    'FIFO',
    () => {
      unlinkSync(file)
      const result = spawnSync('mkfifo', ['-m', '600', file], {
        env: { PATH: '/usr/bin:/bin' },
        timeout: 2_000,
      })
      expect(result.status).toBe(0)
    },
  ],
] as const)(
  'refuses to open or replace unsafe destinations: %s',
  (_case, change) => {
    const store = openWorkspaceJobStopStore(file)
    store.put(requested())
    change()
    const before = lstatSync(file, { bigint: true })
    expect(() => openWorkspaceJobStopStore(file)).toThrow(unavailable)
    expect(() => store.put(requested('new'))).toThrow(unavailable)
    const after = lstatSync(file, { bigint: true })
    expect([after.ino, after.mode, after.nlink]).toEqual([
      before.ino,
      before.mode,
      before.nlink,
    ])
  },
)

test('requires a private parent without symlink ancestors', () => {
  const child = join(directory, 'child')
  mkdirSync(child, { mode: 0o700 })
  const link = `${child}-symlink`
  symlinkSync(child, link)
  mkdirSync(join(child, 'nested'), { mode: 0o700 })
  expect(() =>
    openWorkspaceJobStopStore(join(link, 'nested', 'store.json')),
  ).toThrow(unavailable)
  chmodSync(child, 0o755)
  expect(() => openWorkspaceJobStopStore(join(child, 'store.json'))).toThrow(
    unavailable,
  )
})

test('detects a byte-identical replacement even for an exact retry', () => {
  const store = openWorkspaceJobStopStore(file)
  const row = requested()
  store.put(row)
  const bytes = readFileSync(file)
  const replacement = `${file}.external`
  writeFileSync(replacement, bytes, { mode: 0o600 })
  renameSync(replacement, file)
  expect(() => store.put(row)).toThrow(unavailable)
  expect(() => store.read()).toThrow(unavailable)
  expect(readFileSync(file)).toEqual(bytes)
})

test('stays invalid after a conflicting file appears and disappears', () => {
  const store = openWorkspaceJobStopStore(file)
  openWorkspaceJobStopStore(file).put(requested())
  expect(() => store.read()).toThrow(unavailable)
  unlinkSync(file)
  expect(() => store.put(requested())).toThrow(unavailable)
  expect(readdirSync(directory)).toEqual([])
})
