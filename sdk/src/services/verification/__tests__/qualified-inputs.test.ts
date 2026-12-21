import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  assertQualifiedAllocation,
  canonicalPrivatePath,
  captureQualifiedSourceGuard,
  prepareQualifiedInput,
} from '../qualified-inputs'
import { captureQualifiedCacheIdentity } from '../qualified-cache'

import type { QualifiedInputLimits } from '../qualified-inputs'

const LIMITS: QualifiedInputLimits = Object.freeze({
  maxFiles: 8,
  maxBytesPerFile: 1024,
  maxTotalBytes: 4096,
})

const temporaryRoots: string[] = []

function fixture(files: Readonly<Record<string, string | Uint8Array>>) {
  const container = fs.realpathSync(
    fs.mkdtempSync(
      path.join(fs.realpathSync(tmpdir()), 'openbuff-qualified-inputs-'),
    ),
  )
  temporaryRoots.push(container)
  const sourceRoot = path.join(container, 'source')
  const scratchParent = path.join(container, 'scratch-parent')
  fs.mkdirSync(sourceRoot)
  fs.mkdirSync(scratchParent, { mode: 0o700 })
  for (const [relative, bytes] of Object.entries(files)) {
    const destination = path.join(sourceRoot, ...relative.split('/'))
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    fs.writeFileSync(destination, bytes)
  }
  return { container, sourceRoot, scratchParent }
}

function prepare(
  selected: ReturnType<typeof fixture>,
  includeFiles?: readonly string[],
  limits: QualifiedInputLimits = LIMITS,
) {
  return prepareQualifiedInput({
    sourceRoot: selected.sourceRoot,
    scratchParent: selected.scratchParent,
    limits,
    ...(includeFiles === undefined ? {} : { includeFiles }),
  })
}

function clean(selected: ReturnType<typeof fixture>): void {
  expect(fs.readdirSync(selected.scratchParent)).toEqual([])
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

describe('TV-02 qualified input snapshots', () => {
  test('publication retains captured file identity independently of scratch lifetime', () => {
    const selected = fixture({ 'entry.ts': 'current\n', 'dependency.ts': 'same\n' })
    const allocation = prepare(selected, ['entry.ts', 'dependency.ts'])
    const guard = captureQualifiedSourceGuard(allocation)
    allocation.cleanupPrivateRoot()
    expect(guard.readBeforeText('entry.ts')).toBe('current\n')
    expect(() => guard.assertCurrent()).not.toThrow()
    const dependency = path.join(selected.sourceRoot, 'dependency.ts')
    const previous = path.join(selected.sourceRoot, 'previous.ts')
    fs.renameSync(dependency, previous)
    fs.writeFileSync(dependency, 'same\n')
    expect(() => guard.assertCurrent()).toThrow(/input identity changed/)
  })
  test('copies only selected coherent bytes, includes empty files, and regenerates a stable ownership digest', () => {
    const selected = fixture({
      'nested/z.ts': 'export const z = "fixture-z"\n',
      'empty.txt': '',
      'a.txt': 'alpha',
      'ignored.txt': 'not selected',
    })
    const includeFiles = ['nested/z.ts', 'empty.txt', 'a.txt']
    const first = prepare(selected, includeFiles)
    const privateRoot = path.dirname(first.inputRoot)
    try {
      expect(path.dirname(first.scratchDir)).toBe(privateRoot)
      expect(first.inputRoot).not.toBe(first.scratchDir)
      expect(privateRoot).toContain(
        path.join(selected.scratchParent, 'openbuff-qualified-'),
      )
      expect(fs.lstatSync(privateRoot).mode & 0o777).toBe(0o700)
      expect(fs.readFileSync(path.join(first.inputRoot, 'a.txt'), 'utf8')).toBe(
        'alpha',
      )
      expect(
        fs.readFileSync(path.join(first.inputRoot, 'empty.txt')).byteLength,
      ).toBe(0)
      expect(
        fs.readFileSync(path.join(first.inputRoot, 'nested/z.ts'), 'utf8'),
      ).toContain('fixture-z')
      expect(fs.existsSync(path.join(first.inputRoot, 'ignored.txt'))).toBe(
        false,
      )
      expect(
        fs.lstatSync(path.join(first.inputRoot, 'a.txt')).mode & 0o777,
      ).toBe(0o400)
      fs.writeFileSync(
        path.join(first.scratchDir, 'probe.txt'),
        'private writable fixture',
      )
      expect(
        fs.readFileSync(path.join(first.scratchDir, 'probe.txt'), 'utf8'),
      ).toBe('private writable fixture')
      expect(first.ownershipDigest).toMatch(/^[a-f0-9]{64}$/)
      assertQualifiedAllocation(first)

      const second = prepare(selected, [...includeFiles].reverse())
      try {
        expect(second.ownershipDigest).toBe(first.ownershipDigest)
        expect(second.inputRoot).not.toBe(first.inputRoot)
        expect(second.scratchDir).not.toBe(first.scratchDir)
      } finally {
        second.cleanupPrivateRoot()
      }
    } finally {
      first.cleanupPrivateRoot()
      expect(fs.existsSync(privateRoot)).toBe(false)
      expect(() => first.cleanupPrivateRoot()).not.toThrow()
    }
  })

  test('full-directory snapshots exclude repository metadata but refuse conventional secret files', () => {
    const selected = fixture({
      'src/main.ts': 'export const fixture = 1\n',
      '.git/config': 'benign fixture metadata',
      'node_modules/pkg/index.js': 'module.exports = 1\n',
      '.openbuff/state.json': '{}\n',
    })
    const allocation = prepare(selected)
    try {
      expect(
        fs.existsSync(path.join(allocation.inputRoot, 'src/main.ts')),
      ).toBe(true)
      expect(fs.existsSync(path.join(allocation.inputRoot, '.git'))).toBe(false)
      expect(
        fs.existsSync(path.join(allocation.inputRoot, 'node_modules')),
      ).toBe(false)
      expect(fs.existsSync(path.join(allocation.inputRoot, '.openbuff'))).toBe(
        false,
      )
    } finally {
      allocation.cleanupPrivateRoot()
    }

    for (const secretPath of [
      '.env',
      '.env.local',
      'keys/id_rsa',
      'keys/fixture.pem',
      'credentials.toml',
    ]) {
      const secret = fixture({
        'safe.txt': 'benign',
        [secretPath]: 'non-secret fixture bytes in an excluded path',
      })
      expect(() => prepare(secret)).toThrow(
        /credential-bearing conventional path/,
      )
      clean(secret)
    }
  })

  test('rejects missing, duplicate, metadata, traversal, and non-file selections without leaving scratch', () => {
    const selected = fixture({
      'safe.txt': 'safe fixture',
      '.git/config': 'benign fixture metadata',
      'nested/child.txt': 'a regular file inside a selected directory',
    })
    for (const includeFiles of [
      ['safe.txt', 'missing.txt'],
      ['safe.txt', 'safe.txt'],
      ['.git/config'],
      ['../outside.txt'],
      ['nested/../safe.txt'],
      ['/absolute/path.txt'],
      ['nested\\safe.txt'],
      ['nested'],
      [],
    ]) {
      expect(() => prepare(selected, includeFiles)).toThrow()
      clean(selected)
    }
  })

  test('rejects symlink sources and non-canonical aliased roots', () => {
    const selected = fixture({
      'target.txt': 'benign target',
      'real/other.txt': 'other fixture',
    })
    fs.symlinkSync(
      path.join(selected.sourceRoot, 'target.txt'),
      path.join(selected.sourceRoot, 'alias.txt'),
    )
    expect(() => prepare(selected, ['alias.txt'])).toThrow(
      /symbolic links|canonical/,
    )
    clean(selected)

    const rootAlias = path.join(selected.container, 'source-alias'),
      aliased = { ...selected, sourceRoot: rootAlias }
    fs.symlinkSync(selected.sourceRoot, rootAlias)
    expect(() => prepare(aliased, ['target.txt'])).toThrow(
      /canonical and alias-free/,
    )
    clean(selected)
    expect(() => canonicalPrivatePath(rootAlias, 'Input root')).toThrow(
      /canonical and alias-free/,
    )

    fs.unlinkSync(path.join(selected.sourceRoot, 'alias.txt'))
    fs.symlinkSync(selected.container, path.join(selected.sourceRoot, 'escape'))
    expect(() => prepare(selected)).toThrow(/symbolic links|inconsistent/)
    clean(selected)
  })

  test('enforces file count, per-file bytes, and aggregate byte limits during recursion', () => {
    const selected = fixture({
      'a/first.txt': '12345',
      'b/second.txt': '67890',
      'b/third.txt': 'x',
    })
    const atCountLimit = prepare(selected, undefined, {
      maxFiles: 3,
      maxBytesPerFile: 5,
      maxTotalBytes: 11,
    })
    atCountLimit.cleanupPrivateRoot()
    expect(() =>
      prepare(selected, undefined, {
        maxFiles: 2,
        maxBytesPerFile: 5,
        maxTotalBytes: 11,
      }),
    ).toThrow(/file limit exceeded/)
    clean(selected)
    expect(() =>
      prepare(selected, ['a/first.txt'], {
        maxFiles: 1,
        maxBytesPerFile: 4,
        maxTotalBytes: 10,
      }),
    ).toThrow(/per-file byte limit/)
    clean(selected)
    expect(() =>
      prepare(selected, ['a/first.txt', 'b/second.txt'], {
        maxFiles: 2,
        maxBytesPerFile: 5,
        maxTotalBytes: 9,
      }),
    ).toThrow(/total byte limit exceeded/)
    clean(selected)
  })

  test('refuses unreadable selected inputs without weakening readability checks', () => {
    const selected = fixture({ 'unreadable.txt': 'benign unreadable fixture' })
    const source = path.join(selected.sourceRoot, 'unreadable.txt')
    fs.chmodSync(source, 0)
    try {
      expect(() => prepare(selected, ['unreadable.txt'])).toThrow(
        /not readable by its owner/,
      )
      clean(selected)
    } finally {
      fs.chmodSync(source, 0o600)
    }
  })

  test('detects a source mutation during a read and never admits an incoherent snapshot', () => {
    const selected = fixture({
      'a.txt': 'alpha',
      'b.txt': 'bravo',
    })
    const realReadSync = fs.readSync
    let mutated = false
    function readBufferAndMutate(
      descriptor: number,
      buffer: NodeJS.ArrayBufferView,
      offset: number,
      length: number,
      position: fs.ReadPosition | null,
    ): number
    function readBufferAndMutate(
      descriptor: number,
      buffer: NodeJS.ArrayBufferView,
      options?: fs.ReadOptions,
    ): number
    function readBufferAndMutate(
      descriptor: number,
      buffer: NodeJS.ArrayBufferView,
      offsetOrOptions: number | fs.ReadOptions = {},
      length = buffer.byteLength,
      position: fs.ReadPosition | null = null,
    ): number {
      const options =
        typeof offsetOrOptions === 'number'
          ? { offset: offsetOrOptions, length, position }
          : offsetOrOptions
      const bytesRead = realReadSync(descriptor, buffer, options)
      if (!mutated && Buffer.isBuffer(buffer) && buffer.length > 0) {
        mutated = true
        fs.writeFileSync(path.join(selected.sourceRoot, 'b.txt'), 'BRAVO')
      }
      return bytesRead
    }
    const readSpy = spyOn(fs, 'readSync').mockImplementation(
      readBufferAndMutate,
    )
    try {
      expect(() => prepare(selected)).toThrow(
        /changed while preparing the snapshot/,
      )
      expect(mutated).toBe(true)
      clean(selected)
    } finally {
      readSpy.mockRestore()
    }
  })

  test('detects post-copy state changes and rejects forged allocation identities', () => {
    const selected = fixture({ 'safe.txt': 'original fixture bytes' })
    const allocation = prepare(selected, ['safe.txt'])
    try {
      const snapshot = path.join(allocation.inputRoot, 'safe.txt')
      fs.chmodSync(snapshot, 0o600)
      fs.writeFileSync(snapshot, 'tampered fixture bytes')
      fs.chmodSync(snapshot, 0o400)
      expect(() => assertQualifiedAllocation(allocation)).toThrow(
        /ownership digest|changed while/,
      )
      expect(() =>
        assertQualifiedAllocation({
          kind: 'qualified-input-allocation',
          ownershipDigest: allocation.ownershipDigest,
          manifest: allocation.manifest,
          inputRoot: allocation.inputRoot,
          scratchDir: allocation.scratchDir,
          cleanupPrivateRoot: () => {},
        }),
      ).toThrow(/not registered/)
    } finally {
      allocation.cleanupPrivateRoot()
    }
  })

  test('cleanup is idempotent only after absence and exposes removal failures', () => {
    const selected = fixture({ 'safe.txt': 'safe fixture' })
    const first = prepare(selected, ['safe.txt'])
    const firstRoot = path.dirname(first.inputRoot)
    const realRmSync = fs.rmSync
    const removeSpy = spyOn(fs, 'rmSync').mockImplementation(
      (target, options) => {
        if (target === firstRoot) throw new Error('fixture removal failure')
        return realRmSync(target, options)
      },
    )
    try {
      expect(() => first.cleanupPrivateRoot()).toThrow(
        'fixture removal failure',
      )
      expect(fs.existsSync(firstRoot)).toBe(true)
    } finally {
      removeSpy.mockRestore()
    }
    expect(() => first.cleanupPrivateRoot()).not.toThrow()
    expect(() => first.cleanupPrivateRoot()).not.toThrow()
    expect(() => assertQualifiedAllocation(first)).toThrow(/no longer active/)

    const second = prepare(selected, ['safe.txt'])
    const secondRoot = path.dirname(second.inputRoot)
    fs.rmSync(secondRoot, { recursive: true, force: false })
    expect(() => second.cleanupPrivateRoot()).toThrow(/disappeared before removal could be confirmed/)
    expect(fs.existsSync(secondRoot)).toBe(false)
  })

  test('rejects credential paths inside a shared cache even when they are read-only', () => {
    const selected = fixture({
      'credentials.toml': 'token = "non-secret-fixture-sentinel"',
    })
    const directory = path.join(selected.container, 'readonly-cache')
    fs.mkdirSync(directory)
    fs.copyFileSync(
      path.join(selected.sourceRoot, 'credentials.toml'),
      path.join(directory, 'credentials.toml'),
    )
    fs.chmodSync(path.join(directory, 'credentials.toml'), 0o400)
    fs.chmodSync(directory, 0o500)
    expect(() => captureQualifiedCacheIdentity(directory)).toThrow(
      /credential-bearing/,
    )
    fs.chmodSync(directory, 0o700)
  })

  test('rejects overlapping source and scratch before allocating private state', () => {
    const nested = fixture({ 'safe.txt': 'safe fixture' })
    fs.mkdirSync(path.join(nested.sourceRoot, 'scratch'))
    expect(() =>
      prepareQualifiedInput({
        sourceRoot: nested.sourceRoot,
        scratchParent: path.join(nested.sourceRoot, 'scratch'),
        limits: LIMITS,
        includeFiles: ['safe.txt'],
      }),
    ).toThrow(/must not overlap|canonical/)

    const ancestor = fixture({ 'source/safe.txt': 'safe fixture' })
    expect(() =>
      prepareQualifiedInput({
        sourceRoot: path.join(ancestor.container, 'source'),
        scratchParent: ancestor.container,
        limits: LIMITS,
        includeFiles: ['safe.txt'],
      }),
    ).toThrow(/must not overlap/)
  })
})
