import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  SERVED_CONVERSATION_MAX_BYTES,
  SERVED_CONVERSATION_MAX_TEXT,
  type ServedConversation,
} from '@codebuff/common/types/served-conversation'

import {
  createMemoryConversationStore,
  openServedConversationStore,
  type ConversationBinding,
} from '../conversation-store'

const binding: ConversationBinding = {
  sessionId: 'session-1',
  cwd: '/work/project',
  agentId: 'base',
}
const checkpoint = (text: string): ServedConversation => ({
  version: 1,
  messages: [{ role: 'assistant', text }],
  omitted: false,
})

const testDirectories: string[] = []
function privateDirectory() {
  // Unlike os.tmpdir(), this must not have a world-writable ancestor.
  const directory = mkdtempSync(
    join(realpathSync(homedir()), '.openbuff-conversation-test-'),
  )
  testDirectories.push(directory)
  return directory
}
afterEach(() => {
  for (const directory of testDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true })
  }
})

function onlyRecord(directory: string) {
  const files = readdirSync(directory)
  expect(files).toHaveLength(1)
  return join(directory, files[0])
}

function checkpointOfByteLength(size: number): ServedConversation {
  // Each emoji is four UTF-8 bytes but only two UTF-16 code units.
  const textChunk = '🙂'.repeat(SERVED_CONVERSATION_MAX_TEXT / 2)
  const value: ServedConversation = { ...checkpoint('unused'), messages: [] }
  const messageBytes = Buffer.byteLength(
    JSON.stringify({ role: 'user', text: '' }),
  )
  let remaining = size - Buffer.byteLength(JSON.stringify(value))
  const maxTextBytes = Buffer.byteLength(textChunk)
  while (remaining > maxTextBytes + 2 * (messageBytes + 1)) {
    remaining -= messageBytes + Number(value.messages.length > 0) + maxTextBytes
    value.messages.push({ role: 'user', text: textChunk })
  }
  const textBytes = remaining - messageBytes - Number(value.messages.length > 0)
  value.messages.push({
    role: 'user',
    text: '🙂'.repeat(Math.floor(textBytes / 4)) + 'x'.repeat(textBytes % 4),
  })
  expect(Buffer.byteLength(JSON.stringify(value))).toBe(size)
  return value
}

describe.each(['memory', 'disk'] as const)('%s conversation store', (kind) => {
  const open = () =>
    kind === 'memory'
      ? createMemoryConversationStore()
      : openServedConversationStore(privateDirectory())

  test('requires explicit registration and binds the exact id, cwd, and agent', () => {
    const store = open()
    expect(() => store.check(binding)).toThrow()
    expect(() => store.begin(binding)).toThrow()
    store.register(binding)
    store.check(binding)
    for (const other of [
      { ...binding, cwd: '/work/other' },
      { ...binding, cwd: '/work/project/' },
      { ...binding, cwd: '/work/./project' },
      { ...binding, cwd: 'work/project' },
      { ...binding, agentId: 'other' },
    ]) {
      expect(() => store.register(other)).toThrow()
      expect(() => store.check(other)).toThrow()
      expect(() => store.begin(other)).toThrow()
    }
    const otherId = { ...binding, sessionId: 'other' }
    expect(() => store.check(otherId)).toThrow()
    expect(() => store.begin(otherId)).toThrow()
    const run = store.begin(binding)
    expect(run.previous).toBeUndefined()
    expect(run.interrupted).toBe(false)
    run.commit(checkpoint('first'))
    store.register(otherId)
    expect(store.begin(otherId).previous).toBeUndefined()
    store.register(binding)
    expect(store.begin(binding).previous).toEqual(checkpoint('first'))
  })

  test('inspection is bound, read-only, and distinguishes a checkpoint from a reserved turn', () => {
    const store = open()
    expect(() => store.inspect!(binding)).toThrow()
    store.register(binding)
    expect(store.inspect!(binding)).toEqual({ phase: 'empty', hasCheckpoint: false, omitted: false })
    const run = store.begin(binding)
    expect(store.inspect!(binding)).toEqual({ phase: 'running', hasCheckpoint: false, omitted: false })
    run.commit({ ...checkpoint('private evidence'), omitted: true })
    expect(store.inspect!(binding)).toEqual({ phase: 'completed', hasCheckpoint: true, omitted: true })
    const next = store.begin(binding)
    expect(store.inspect!(binding)).toEqual({ phase: 'running', hasCheckpoint: true, omitted: true })
    expect(() => store.inspect!({ ...binding, cwd: '/work/other' })).toThrow()
    next.commit(checkpoint('new capture'))
    expect(store.inspect!(binding)).toEqual({ phase: 'completed', hasCheckpoint: true, omitted: false })
  })

  test('new generations supersede stale callbacks and a generation commits only once', () => {
    const store = open()
    store.register(binding)
    store.begin(binding).commit(checkpoint('baseline'))
    const stale = store.begin(binding)
    const current = store.begin(binding)
    expect(current.previous).toEqual(checkpoint('baseline'))
    expect(current.interrupted).toBe(true)
    expect(() => stale.commit(checkpoint('stale'))).toThrow()
    current.commit(checkpoint('current'))
    expect(() => current.commit(checkpoint('duplicate'))).toThrow()
    const next = store.begin(binding)
    expect(next.previous).toEqual(checkpoint('current'))
    expect(next.interrupted).toBe(false)
  })

  test('caller mutations cannot change reserved or committed context', () => {
    const store = open()
    const inputBinding = { ...binding }
    store.register(inputBinding)
    const first = store.begin(inputBinding)
    const value = checkpoint('original')
    inputBinding.cwd = '/work/unrelated'
    first.commit(value)
    value.messages[0].text = 'mutated input'
    const second = store.begin(binding)
    expect(second.previous).toEqual(checkpoint('original'))
    second.previous!.messages[0].text = 'mutated output'
    expect(store.begin(binding).previous).toEqual(checkpoint('original'))
  })

  test('enforces the strict checkpoint schema and 2 MiB serialized UTF-8 bound', () => {
    const store = open()
    store.register(binding)
    const first = store.begin(binding)
    expect(() =>
      first.commit({
        ...checkpoint('text'),
        permissions: [],
      } as ServedConversation),
    ).toThrow()
    const max = checkpointOfByteLength(SERVED_CONVERSATION_MAX_BYTES)
    expect(() =>
      first.commit(checkpointOfByteLength(SERVED_CONVERSATION_MAX_BYTES + 1)),
    ).toThrow()
    first.commit(max)
    expect(store.begin(binding).previous).toEqual(max)
  })
})

describe('disk conversation store', () => {
  test('persists an explicit empty record and can commit the next turn after reopening', () => {
    const directory = privateDirectory()
    const initial = openServedConversationStore(directory)
    expect(readdirSync(directory)).toEqual([])
    // Even untrusted id spellings are not used as path components.
    const id = { ...binding, sessionId: '../sibling/../../another' }
    initial.register(id)
    const file = onlyRecord(directory)
    const empty = readFileSync(file)
    const emptyInode = statSync(file).ino
    initial.register(id)
    expect(statSync(file).ino).toBe(emptyInode)
    expect(readFileSync(file)).toEqual(empty)
    initial.begin(id).commit(checkpoint('before restart'))

    const reopened = openServedConversationStore(directory)
    reopened.check(id)
    const run = reopened.begin(id)
    expect(run.previous).toEqual(checkpoint('before restart'))
    expect(run.interrupted).toBe(false)
    run.commit(checkpoint('after restart'))
    const next = openServedConversationStore(directory).begin(id)
    expect(next.previous).toEqual(checkpoint('after restart'))
    expect(next.interrupted).toBe(false)
    const stat = statSync(onlyRecord(directory))
    expect(stat.mode & 0o7777).toBe(0o600)
    expect(stat.nlink).toBe(1)
  })

  test.each([[false], [true]])(
    'retains the running marker on restart (previous checkpoint: %s)',
    (withPrevious) => {
      const directory = privateDirectory()
      const initial = openServedConversationStore(directory)
      const previous = withPrevious
        ? checkpoint('last completed checkpoint')
        : undefined
      initial.register(binding)
      if (previous) initial.begin(binding).commit(previous)
      const crashed = initial.begin(binding)
      const file = onlyRecord(directory)
      const marker = readFileSync(file)
      const markerInode = statSync(file).ino
      expect(JSON.parse(marker.toString()).phase).toBe('running')
      const reopened = openServedConversationStore(directory)
      reopened.register(binding)
      reopened.check(binding)
      expect(statSync(file).ino).toBe(markerInode)
      expect(readFileSync(file)).toEqual(marker)

      const next = reopened.begin(binding)
      expect(next.interrupted).toBe(true)
      expect(next.previous).toEqual(previous)
      expect(() => crashed.commit(checkpoint('obsolete'))).toThrow()
      next.commit(checkpoint('recovered'))
      expect(
        openServedConversationStore(directory).begin(binding).previous,
      ).toEqual(checkpoint('recovered'))
    },
  )

  test('missing records cannot be implicitly recovered or changed by stale closures', () => {
    const directory = privateDirectory()
    const store = openServedConversationStore(directory)
    store.register(binding)
    const missing = store.begin(binding)
    unlinkSync(onlyRecord(directory))
    const reopened = openServedConversationStore(directory)
    expect(() => reopened.check(binding)).toThrow()
    expect(() => reopened.begin(binding)).toThrow()
    expect(() => missing.commit(checkpoint('must not recreate'))).toThrow()
    expect(readdirSync(directory)).toEqual([])
    reopened.register(binding)
    const next = reopened.begin(binding)
    expect(next.interrupted).toBe(false)
    expect(next.previous).toBeUndefined()
    expect(() => missing.commit(checkpoint('still stale'))).toThrow()
  })

  test('rejects same-generation external edits', () => {
    const directory = privateDirectory()
    const store = openServedConversationStore(directory)
    store.register(binding)
    store.begin(binding).commit(checkpoint('baseline'))
    const edited = store.begin(binding)
    const file = onlyRecord(directory)
    const running = readFileSync(file, 'utf8')
    const altered = running.replace('baseline', 'altered!')
    expect(altered).not.toBe(running)
    expect(altered.length).toBe(running.length)
    writeFileSync(file, altered)
    expect(() =>
      edited.commit(checkpoint('must not overwrite edits')),
    ).toThrow()
    expect(readFileSync(file, 'utf8')).toBe(altered)
    onlyRecord(directory)
  })

  test('rejects an external replacement even if the bytes match', () => {
    const directory = privateDirectory()
    const store = openServedConversationStore(directory)
    store.register(binding)
    const replaced = store.begin(binding)
    const file = onlyRecord(directory)
    const snapshot = readFileSync(file)
    const replacement = join(directory, 'replacement')
    writeFileSync(replacement, snapshot, { mode: 0o600 })
    renameSync(replacement, file)
    expect(() =>
      replaced.commit(checkpoint('must not overwrite replacement')),
    ).toThrow()
    expect(readFileSync(file)).toEqual(snapshot)
    onlyRecord(directory)
  })

  test.each([
    [
      'symlink',
      (file: string) => {
        renameSync(file, `${file}.backup`)
        symlinkSync(`${file}.backup`, file)
      },
    ],
    ['hardlink', (file: string) => linkSync(file, `${file}.alias`)],
    [
      'directory',
      (file: string) => {
        unlinkSync(file)
        mkdirSync(file, { mode: 0o700 })
      },
    ],
    ['non-private file', (file: string) => chmodSync(file, 0o644)],
    [
      'oversize file',
      (file: string) => truncateSync(file, SERVED_CONVERSATION_MAX_BYTES * 2),
    ],
    [
      'invalid UTF-8',
      (file: string) => writeFileSync(file, Buffer.from([0xc0, 0xaf])),
    ],
    ['broken JSON', (file: string) => writeFileSync(file, '{')],
    [
      'duplicate keys',
      (file: string) =>
        writeFileSync(
          file,
          '{"version":2,' + readFileSync(file, 'utf8').slice(1),
        ),
    ],
    [
      'unexpected version',
      (file: string) => rewrite(file, (record) => ({ ...record, version: 2 })),
    ],
    [
      'extra field',
      (file: string) =>
        rewrite(file, (record) => ({ ...record, injected: true })),
    ],
    [
      'wrong record binding',
      (file: string) =>
        rewrite(file, (record) => ({
          ...record,
          binding: { ...binding, sessionId: 'different session' },
        })),
    ],
    [
      'contradictory phase',
      (file: string) =>
        rewrite(file, (record) => ({ ...record, phase: 'empty' })),
    ],
    [
      'missing generation',
      (file: string) => rewrite(file, ({ generation: _, ...record }) => record),
    ],
    [
      'invalid saved checkpoint',
      (file: string) =>
        rewrite(file, (record) => ({ ...record, checkpoint: { state: {} } })),
    ],
    [
      'oversize saved checkpoint',
      (file: string) =>
        rewrite(file, (record) => ({
          ...record,
          checkpoint: checkpointOfByteLength(SERVED_CONVERSATION_MAX_BYTES + 1),
        })),
    ],
  ] as const)(
    'refuses to read or overwrite unsafe or corrupt records: %s',
    (_name, damage) => {
      const directory = privateDirectory()
      const initial = openServedConversationStore(directory)
      initial.register(binding)
      initial.begin(binding).commit(checkpoint('last completed checkpoint'))
      const inFlight = initial.begin(binding)
      damage(onlyRecord(directory))
      const reopened = openServedConversationStore(directory)
      expect(() => reopened.register(binding)).toThrow()
      expect(() => reopened.check(binding)).toThrow()
      expect(() => reopened.begin(binding)).toThrow()
      expect(() => inFlight.commit(checkpoint('must not overwrite'))).toThrow()
    },
  )

  test('requires an existing absolute private directory without symlink or writable ancestors', () => {
    const outer = privateDirectory()
    const directory = join(outer, 'records')
    expect(() => openServedConversationStore('relative')).toThrow()
    expect(() => openServedConversationStore(directory)).toThrow()
    mkdirSync(directory, { mode: 0o755 })
    expect(() => openServedConversationStore(directory)).toThrow()
    chmodSync(directory, 0o700)
    const store = openServedConversationStore(directory)
    store.register(binding)
    const link = join(outer, 'link')
    symlinkSync(directory, link)
    mkdirSync(join(directory, 'nested'), { mode: 0o700 })
    expect(() => openServedConversationStore(link)).toThrow()
    expect(() => openServedConversationStore(join(link, 'nested'))).toThrow()
    chmodSync(outer, 0o1777)
    expect(() => openServedConversationStore(directory)).toThrow()
    expect(() => store.check(binding)).toThrow()
    chmodSync(outer, 0o700)
    renameSync(directory, join(outer, 'moved'))
    mkdirSync(directory, { mode: 0o700 })
    expect(() => store.register(binding)).toThrow()
  })
})

function rewrite(
  file: string,
  change: (record: Record<string, unknown>) => Record<string, unknown>,
) {
  writeFileSync(
    file,
    JSON.stringify(change(JSON.parse(readFileSync(file, 'utf8')))),
  )
}
