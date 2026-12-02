import { describe, expect, spyOn, test } from 'bun:test'
import { open, type FileHandle } from 'node:fs/promises'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { MAX_FILE_CHANGES_PER_TRANSACTION } from '@codebuff/common/actions'
import { createMockFs } from '@codebuff/common/testing/mocks/filesystem'
import {
  fileMutationResultV1Schema,
  getConfirmedAppliedActionsV1,
} from '@codebuff/common/tools/results/filesystem'
import {
  getContentHash,
  getExactContentHash,
  getObservationContentHash,
} from '@codebuff/common/util/content-hash'
import type { CodebuffFileSystem } from '@codebuff/common/types/filesystem'
import type { PathLike } from 'node:fs'

import { WorkspaceMutationBroker } from '../services/workspace-mutation-broker'
import { changeFile, changeFiles } from '../tools/change-file'
import { createNodeFileSystem } from '../tools/node-filesystem'
import {
  createTransactionIntentLogForWorkspace,
  recoverAndRevertInterruptedTransactions,
} from '../tools/transaction-intent-log'

const capabilityIssuer = {
  projectId: '/repo',
  runId: 'change-file-tests',
}

function returnRawBytes(fs: CodebuffFileSystem): void {
  const read = fs.readFile.bind(fs)
  fs.readFile = (async (filePath: PathLike, encoding?: unknown) => {
    const content = await read(filePath, 'utf8')
    return encoding ? content : Buffer.from(content)
  }) as CodebuffFileSystem['readFile']
}

async function createBrokeredTransactionFixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'openbuff-change-file-tx-'))
  const close = () => rmSync(root, { recursive: true, force: true })
  try {
    const cwd = join(realpathSync(root), 'project')
    const stateDir = join(realpathSync(root), 'state')
    mkdirSync(cwd)
    mkdirSync(stateDir)
    for (const [path, content] of Object.entries(files)) {
      const target = join(cwd, path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content)
    }
    const broker = await WorkspaceMutationBroker.create({ cwd, stateDir })
    const fs = createNodeFileSystem({ mutationBroker: broker })
    const intentLog = createTransactionIntentLogForWorkspace({ cwd, stateDir })
    return { broker, cwd, fs, intentLog, stateDir, close }
  } catch (error) {
    close()
    throw error
  }
}

const patchPreimages = {
  'src/one.ts': 'const one = 1\n',
  'src/two.ts': 'const two = 1\n',
}
const patchChanges = [
  {
    type: 'patch',
    path: 'src/one.ts',
    content: '@@ -1,1 +1,1 @@\n-const one = 1\n+const one = 2\n',
  },
  {
    type: 'patch',
    path: 'src/two.ts',
    content: '@@ -1,1 +1,1 @@\n-const two = 1\n+const two = 2\n',
  },
]

const intentEvents = (filePath: string) =>
  readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)

describe('changeFile', () => {
  test('returns a canonical authority-backed result for string replacements', async () => {
    const fs = createMockFs({
      files: {
        '/repo/src/file.ts': 'const value = 1\n',
      },
    })

    const result = await changeFile({
      parameters: {
        type: 'patch',
        path: 'src/file.ts',
        content: '@@ -1,1 +1,1 @@\n-const value = 1\n+const value = 2\n',
      },
      cwd: '/repo',
      fs,
      capabilityIssuer,
    })

    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      kind: 'file_mutation_result',
      version: 1,
      outcome: 'applied',
      actions: [
        expect.objectContaining({
          action: 'update',
          path: 'src/file.ts',
          outcome: 'applied',
          afterContent: 'const value = 2\n',
          editAnchor: expect.objectContaining({
            startLine: 1,
            endLine: 2,
            contentHash: getContentHash('const value = 2\n'),
            readCapability: expect.stringContaining('cap.v4.'),
          }),
        }),
      ],
    })
    expect(await fs.readFile('/repo/src/file.ts', 'utf-8')).toBe(
      'const value = 2\n',
    )
  })

  test('accepts absolute prompt paths when they resolve inside the project', async () => {
    const fs = createMockFs({
      files: {
        '/repo/src/file.ts': 'const value = 1\n',
      },
    })

    const result = await changeFile({
      parameters: {
        type: 'patch',
        path: '/repo/src/file.ts',
        content: '@@ -1,1 +1,1 @@\n-const value = 1\n+const value = 2\n',
      },
      cwd: '/repo',
      fs,
      capabilityIssuer,
    })

    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'applied',
      actions: [
        expect.objectContaining({
          action: 'update',
          outcome: 'applied',
          afterContent: 'const value = 2\n',
        }),
      ],
    })
    expect(await fs.readFile('/repo/src/file.ts', 'utf-8')).toBe(
      'const value = 2\n',
    )
  })

  test('returns a canonical authority-backed result for new file writes', async () => {
    const fs = createMockFs()

    const result = await changeFile({
      parameters: {
        type: 'file',
        path: 'src/file.ts',
        content: 'const value = 1\n',
      },
      cwd: '/repo',
      fs,
      capabilityIssuer,
    })

    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'applied',
      actions: [
        expect.objectContaining({
          action: 'create',
          afterContent: 'const value = 1\n',
        }),
      ],
    })
    expect(await fs.readFile('/repo/src/file.ts', 'utf-8')).toBe(
      'const value = 1\n',
    )
  })

  test('accepts absolute file-write prompt paths when they resolve inside the project', async () => {
    const fs = createMockFs()

    const result = await changeFile({
      parameters: {
        type: 'file',
        path: '/repo/src/file.ts',
        content: 'const value = 1\n',
      },
      cwd: '/repo',
      fs,
      capabilityIssuer,
    })

    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'applied',
      actions: [
        expect.objectContaining({
          action: 'create',
          afterContent: 'const value = 1\n',
        }),
      ],
    })
    expect(await fs.readFile('/repo/src/file.ts', 'utf-8')).toBe(
      'const value = 1\n',
    )
  })

  test('accepts paths whose file names start with two dots inside the project', async () => {
    const fs = createMockFs()

    const result = await changeFile({
      parameters: {
        type: 'file',
        path: '..config',
        content: 'value = true\n',
      },
      cwd: '/repo',
      fs,
      capabilityIssuer,
    })

    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'applied',
      actions: [expect.objectContaining({ path: '..config' })],
    })
    expect(await fs.readFile('/repo/..config', 'utf-8')).toBe('value = true\n')
  })

  test('returns a canonical result for overwritten file writes', async () => {
    const fs = createMockFs({
      files: {
        '/repo/src/file.ts': 'const value = 1\n',
      },
    })

    const result = await changeFile({
      parameters: {
        type: 'file',
        path: 'src/file.ts',
        content: 'const value = 2\n',
      },
      cwd: '/repo',
      fs,
      capabilityIssuer,
    })

    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'applied',
      actions: [
        expect.objectContaining({
          action: 'update',
          afterContent: 'const value = 2\n',
        }),
      ],
    })
    expect(await fs.readFile('/repo/src/file.ts', 'utf-8')).toBe(
      'const value = 2\n',
    )
  })

  test('preserves BOM and line-ending bytes for a whole-file rewrite', async () => {
    const fs = createMockFs({
      files: {
        '/repo/src/file.txt': 'before\r\nafter\r\n',
      },
    })
    const content = '\uFEFFupdated\r\nnext\r\n'

    const result = await changeFile({
      parameters: {
        type: 'file',
        path: 'src/file.txt',
        content,
      },
      cwd: '/repo',
      fs,
      capabilityIssuer,
    })

    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'applied',
      actions: [
        expect.objectContaining({ action: 'update', afterContent: content }),
      ],
    })
    expect(await fs.readFile('/repo/src/file.txt', 'utf-8')).toBe(content)
  })

  test('uses conditionalCommit for updates when the adapter provides it', async () => {
    const fs = createMockFs({ files: { '/repo/src/file.ts': 'before\n' } })
    let conditionalCalls = 0
    fs.conditionalCommit = async () => {
      conditionalCalls += 1
      return { applied: false, actualHash: getContentHash('external\n') }
    }

    const result = await changeFile({
      parameters: { type: 'file', path: 'src/file.ts', content: 'after\n' },
      cwd: '/repo',
      fs,
      capabilityIssuer,
    })

    expect(conditionalCalls).toBe(1)
    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      outcome: 'not_applied',
      errors: [expect.objectContaining({ code: 'stale_state' })],
    })
    expect(await fs.readFile('/repo/src/file.ts', 'utf-8')).toBe('before\n')
  })

  test('reports update for a rejected unguarded write to an existing file', async () => {
    const fs = createMockFs({ files: { '/repo/src/file.ts': 'before\n' } })
    fs.conditionalCommit = async () => ({
      applied: false,
      actualHash: getContentHash('external\n'),
    })

    const result = await changeFile({
      // Absolute prompt path: the failure result must still report the
      // project-relative path, like the applied branch does.
      parameters: {
        type: 'file',
        path: '/repo/src/file.ts',
        content: 'after\n',
      },
      cwd: '/repo',
      fs,
      capabilityIssuer,
    })

    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      outcome: 'not_applied',
      actions: [
        expect.objectContaining({
          action: 'update',
          path: 'src/file.ts',
          outcome: 'not_applied',
        }),
      ],
      errors: [expect.objectContaining({ code: 'stale_state' })],
    })
    expect(await fs.readFile('/repo/src/file.ts', 'utf-8')).toBe('before\n')
  })

  test('logs a redacted diagnostic when a guarded update is stale', async () => {
    const fs = createMockFs({ files: { '/repo/src/file.ts': 'current\n' } })
    const logged: Array<{ data: unknown; message?: string }> = []
    const logger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (data: unknown, message?: string) => {
        logged.push({ data, message })
      },
    }

    const result = await changeFile({
      parameters: {
        type: 'file',
        path: 'src/file.ts',
        content: 'sensitive-new-content\n',
        expectedHash: getContentHash('stale\n'),
      },
      cwd: '/repo',
      fs,
      capabilityIssuer,
      logger,
    })

    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      outcome: 'not_applied',
      errors: [expect.objectContaining({ code: 'stale_state' })],
    })
    expect(logged).toHaveLength(1)
    expect(logged[0].data).toEqual({
      path: 'src/file.ts',
      type: 'file',
      byteLength: Buffer.byteLength('sensitive-new-content\n'),
      code: 'stale_state',
    })
    const serialized = JSON.stringify(logged[0])
    expect(serialized).not.toContain('sensitive-new-content')
    expect(serialized).not.toContain('current')
    expect(await fs.readFile('/repo/src/file.ts', 'utf-8')).toBe('current\n')
  })

  test('fails closed for a guarded update when conditional commit is unavailable', async () => {
    const fs = createMockFs({ files: { '/repo/src/file.ts': 'before\n' } })
    fs.conditionalCommit = undefined

    const result = await changeFile({
      parameters: {
        type: 'file',
        path: 'src/file.ts',
        content: 'after\n',
        expectedHash: getContentHash('before\n'),
      },
      cwd: '/repo',
      fs,
      capabilityIssuer,
    })

    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      outcome: 'not_applied',
      errors: [expect.objectContaining({ code: 'unsupported' })],
    })
    expect(await fs.readFile('/repo/src/file.ts', 'utf-8')).toBe('before\n')
  })

  test('rejects absolute paths outside the project', async () => {
    const fs = createMockFs()

    await expect(
      changeFile({
        parameters: {
          type: 'file',
          path: '/outside/file.ts',
          content: 'const value = 1\n',
        },
        cwd: '/repo',
        fs,
      }),
    ).rejects.toThrow('file path is outside the project directory')
  })

  test('applies multiple preflighted file changes with a verified receipt', async () => {
    const fs = createMockFs({
      files: {
        '/repo/src/one.ts': 'const one = 1\n',
        '/repo/src/two.ts': 'const two = 1\n',
      },
    })

    const result = await changeFiles({
      parameters: [
        {
          type: 'patch',
          path: 'src/one.ts',
          content: '@@ -1,1 +1,1 @@\n-const one = 1\n+const one = 2\n',
        },
        {
          type: 'patch',
          path: 'src/two.ts',
          content: '@@ -1,1 +1,1 @@\n-const two = 1\n+const two = 2\n',
        },
      ],
      cwd: '/repo',
      fs,
      capabilityIssuer,
    })

    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'applied',
      actions: [
        expect.objectContaining({
          path: 'src/one.ts',
          outcome: 'applied',
          afterContent: 'const one = 2\n',
        }),
        expect.objectContaining({
          path: 'src/two.ts',
          outcome: 'applied',
          afterContent: 'const two = 2\n',
        }),
      ],
    })
    expect(await fs.readFile('/repo/src/one.ts', 'utf-8')).toBe(
      'const one = 2\n',
    )
    expect(await fs.readFile('/repo/src/two.ts', 'utf-8')).toBe(
      'const two = 2\n',
    )
  })

  test('does not write any file when one coordinated change fails to prepare', async () => {
    const fs = createMockFs({
      files: {
        '/repo/src/one.ts': 'const one = 1\n',
        '/repo/src/two.ts': 'const two = 1\n',
      },
    })

    const result = await changeFiles({
      parameters: [
        {
          type: 'patch',
          path: 'src/one.ts',
          content: '@@ -1,1 +1,1 @@\n-const one = 1\n+const one = 2\n',
        },
        {
          type: 'patch',
          path: 'src/two.ts',
          content: '@@ -1,1 +1,1 @@\n-const missing = 1\n+const missing = 2\n',
        },
      ],
      cwd: '/repo',
      fs,
      capabilityIssuer,
    })

    // Parsed unconditionally: a shape regression must fail the test instead of
    // silently skipping these assertions.
    const mutation = fileMutationResultV1Schema.parse(
      result[0]?.type === 'json' ? result[0].value : null,
    )
    expect(mutation).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'not_applied',
    })
    expect(
      mutation.actions.every(
        (action) =>
          action.afterContent === undefined && action.editAnchor === undefined,
      ),
    ).toBe(true)
    expect(await fs.readFile('/repo/src/one.ts', 'utf-8')).toBe(
      'const one = 1\n',
    )
    expect(await fs.readFile('/repo/src/two.ts', 'utf-8')).toBe(
      'const two = 1\n',
    )
  })

  test('rolls back files written before a coordinated write failure', async () => {
    const files: Record<string, string> = {
      '/repo/src/one.ts': 'const one = 1\n',
      '/repo/src/two.ts': 'const two = 1\n',
    }
    let failedWrite = false
    const fs = createMockFs({
      files,
      readFileImpl: async (path) => {
        const content = files[path]
        if (content === undefined)
          throw Object.assign(new Error('not found'), { code: 'ENOENT' })
        return content
      },
      writeFileImpl: async (path, content) => {
        if (path === '/repo/src/two.ts' && !failedWrite) {
          failedWrite = true
          throw new Error('disk full')
        }
        files[path] = content
      },
    })

    const result = await changeFiles({
      parameters: [
        {
          type: 'patch',
          path: 'src/one.ts',
          content: '@@ -1,1 +1,1 @@\n-const one = 1\n+const one = 2\n',
        },
        {
          type: 'patch',
          path: 'src/two.ts',
          content: '@@ -1,1 +1,1 @@\n-const two = 1\n+const two = 2\n',
        },
      ],
      cwd: '/repo',
      fs,
    })

    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'unconfirmed',
      actions: [
        expect.objectContaining({ outcome: 'rolled_back' }),
        expect.objectContaining({ outcome: 'unconfirmed' }),
      ],
      authorityReceipt: expect.objectContaining({ status: 'rolled_back' }),
    })
    expect(files['/repo/src/one.ts']).toBe('const one = 1\n')
    expect(files['/repo/src/two.ts']).toBe('const two = 1\n')
  })

  test('reports an incomplete rollback without claiming atomic restoration', async () => {
    const files: Record<string, string> = {
      '/repo/src/one.ts': 'const one = 1\n',
      '/repo/src/two.ts': 'const two = 1\n',
    }
    const fs = createMockFs({
      files,
      readFileImpl: async (path) => {
        const content = files[path]
        if (content === undefined)
          throw Object.assign(new Error('not found'), { code: 'ENOENT' })
        return content
      },
      writeFileImpl: async (path, content) => {
        if (path === '/repo/src/two.ts') throw new Error('disk full')
        if (path === '/repo/src/one.ts' && content === 'const one = 1\n') {
          throw new Error('rollback denied')
        }
        files[path] = content
      },
    })

    const result = await changeFiles({
      parameters: [
        {
          type: 'patch',
          path: 'src/one.ts',
          content: '@@ -1,1 +1,1 @@\n-const one = 1\n+const one = 2\n',
        },
        {
          type: 'patch',
          path: 'src/two.ts',
          content: '@@ -1,1 +1,1 @@\n-const two = 1\n+const two = 2\n',
        },
      ],
      cwd: '/repo',
      fs,
    })

    const value = result[0]?.type === 'json' ? result[0].value : undefined
    const mutation = fileMutationResultV1Schema.parse(value)
    expect(value).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'rollback_incomplete',
      actions: expect.arrayContaining([
        expect.objectContaining({
          path: 'src/one.ts',
          outcome: 'applied',
          rollback: expect.objectContaining({
            attempted: true,
            succeeded: false,
          }),
        }),
      ]),
      authorityReceipt: expect.objectContaining({
        status: 'rollback_incomplete',
      }),
    })
    expect(files['/repo/src/one.ts']).toBe('const one = 2\n')
    expect(
      getConfirmedAppliedActionsV1(mutation).map((action) => action.path),
    ).toEqual(['src/one.ts'])
    expect(mutation.actions[0]?.forward).toEqual({
      outcome: 'applied',
      afterHashes: { 'src/one.ts': getExactContentHash('const one = 2\n') },
    })
    expect(mutation.actions[1]?.forward?.outcome).toBe('unconfirmed')
    expect(mutation.actions[1]?.outcome).toBe('unconfirmed')
  })

  test('does not overwrite an external edit when conditional rollback detects a conflict', async () => {
    const fs = createMockFs({
      files: {
        '/repo/src/one.ts': 'one-before\n',
        '/repo/src/two.ts': 'two-before\n',
      },
    })
    const conditionalCommit = fs.conditionalCommit!.bind(fs)
    fs.conditionalCommit = async (filePath, data, options) => {
      if (String(filePath) === '/repo/src/two.ts') {
        await fs.writeFile('/repo/src/one.ts', 'external\n')
        throw new Error('disk full')
      }
      return conditionalCommit(filePath, data, options)
    }

    const result = await changeFiles({
      parameters: [
        {
          type: 'file',
          path: 'src/one.ts',
          content: 'one-after\n',
          expectedHash: getContentHash('one-before\n'),
        },
        {
          type: 'file',
          path: 'src/two.ts',
          content: 'two-after\n',
          expectedHash: getContentHash('two-before\n'),
        },
      ],
      cwd: '/repo',
      fs,
    })

    const mutation = fileMutationResultV1Schema.parse(
      result[0]?.type === 'json' ? result[0].value : null,
    )
    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      outcome: 'rollback_incomplete',
      actions: [
        expect.objectContaining({
          path: 'src/one.ts',
          rollback: expect.objectContaining({ succeeded: false }),
          error: expect.objectContaining({ code: 'rollback_incomplete' }),
        }),
        expect.anything(),
      ],
    })
    expect(await fs.readFile('/repo/src/one.ts', 'utf-8')).toBe('external\n')
    expect(getConfirmedAppliedActionsV1(mutation)).toEqual([])
    expect(mutation.actions[0]).toMatchObject({
      outcome: 'rollback_incomplete',
      afterHash: getExactContentHash('external\n'),
      forward: {
        outcome: 'applied',
        afterHashes: { 'src/one.ts': getExactContentHash('one-after\n') },
      },
    })
  })

  test('[B03] rejected forward preserves foreign bytes without compensation or confirmed actions', async () => {
    const before = 'before\n'
    const foreign = 'foreign\r\n'
    const fs = createMockFs({ files: { '/repo/file.txt': before } })
    const adapterReturns: unknown[] = []
    fs.conditionalCommit = async () => {
      await fs.writeFile('/repo/file.txt', foreign)
      const result = {
        applied: false as const,
        actualHash: getExactContentHash(foreign),
      }
      adapterReturns.push(result)
      return result
    }
    const output = await changeFiles({
      parameters: [
        {
          type: 'file',
          path: 'file.txt',
          content: 'after\n',
          expectedHash: getContentHash(before),
        },
      ],
      cwd: '/repo',
      fs,
    })
    const mutation = fileMutationResultV1Schema.parse(
      output[0]?.type === 'json' ? output[0].value : null,
    )
    expect(adapterReturns).toHaveLength(1)
    expect(
      adapterReturns.every(
        (result) => (result as { applied: boolean }).applied === false,
      ),
    ).toBe(true)
    expect(getConfirmedAppliedActionsV1(mutation)).toEqual([])
    expect(mutation.actions[0]).toMatchObject({
      outcome: 'not_applied',
      forward: {
        outcome: 'not_applied',
        afterHashes: { 'file.txt': getExactContentHash(foreign) },
      },
    })
    expect(mutation.actions[0]?.rollback).toBeUndefined()
    expect(mutation.errors.some((error) => error.code === 'stale_state')).toBe(
      true,
    )
    expect(await fs.readFile('/repo/file.txt', 'utf8')).toBe(foreign)
    expect(mutation.authorityReceipt?.finalHashes['file.txt']).toBe(
      getExactContentHash(foreign),
    )
  })

  test('[B03] rejected second forward and conflicting first rollback preserve both foreign files', async () => {
    const fs = createMockFs({
      files: {
        '/repo/one.txt': 'one-before\n',
        '/repo/two.txt': 'two-before\n',
      },
    })
    const commit = fs.conditionalCommit!.bind(fs)
    const attempted: string[] = []
    fs.conditionalCommit = async (filePath, data, options) => {
      attempted.push(String(filePath))
      if (String(filePath) === '/repo/two.txt') {
        await fs.writeFile('/repo/one.txt', 'one-foreign\n')
        await fs.writeFile('/repo/two.txt', 'two-foreign\n')
        return {
          applied: false,
          actualHash: getExactContentHash('two-foreign\n'),
        }
      }
      return commit(filePath, data, options)
    }
    const result = await changeFiles({
      parameters: [
        { type: 'file', path: 'one.txt', content: 'one-after\n' },
        { type: 'file', path: 'two.txt', content: 'two-after\n' },
      ],
      cwd: '/repo',
      fs,
    })
    const mutation = fileMutationResultV1Schema.parse(
      result[0]?.type === 'json' ? result[0].value : null,
    )
    expect(attempted).toEqual([
      '/repo/one.txt',
      '/repo/two.txt',
      '/repo/one.txt',
    ])
    expect(mutation.outcome).toBe('rollback_incomplete')
    expect(mutation.actions).toMatchObject([
      {
        outcome: 'rollback_incomplete',
        forward: { outcome: 'applied' },
        rollback: { attempted: true, succeeded: false },
      },
      { outcome: 'not_applied', forward: { outcome: 'not_applied' } },
    ])
    expect(mutation.actions[1]?.rollback).toBeUndefined()
    expect(getConfirmedAppliedActionsV1(mutation)).toEqual([])
    expect(await fs.readFile('/repo/one.txt', 'utf8')).toBe('one-foreign\n')
    expect(await fs.readFile('/repo/two.txt', 'utf8')).toBe('two-foreign\n')
    expect(mutation.authorityReceipt?.finalHashes).toMatchObject({
      'one.txt': getExactContentHash('one-foreign\n'),
      'two.txt': getExactContentHash('two-foreign\n'),
    })
  })

  test('[B03] rejected forward cannot roll back foreign bytes equal to the intended postimage', async () => {
    const fs = createMockFs({ files: { '/repo/file.txt': 'before\n' } })
    const conditionalCommit = fs.conditionalCommit!.bind(fs)
    let attempts = 0
    fs.conditionalCommit = async (filePath, data, options) => {
      attempts++
      if (attempts === 1) {
        await fs.writeFile('/repo/file.txt', 'after\n')
        return { applied: false, actualHash: getExactContentHash('after\n') }
      }
      return conditionalCommit(filePath, data, options)
    }
    const output = await changeFiles({
      parameters: [
        {
          type: 'file',
          path: 'file.txt',
          content: 'after\n',
          expectedHash: getContentHash('before\n'),
        },
      ],
      cwd: '/repo',
      fs,
    })
    const mutation = fileMutationResultV1Schema.parse(
      output[0]?.type === 'json' ? output[0].value : null,
    )
    expect(attempts).toBe(1)
    expect(mutation.outcome).toBe('not_applied')
    expect(getConfirmedAppliedActionsV1(mutation)).toEqual([])
    expect(await fs.readFile('/repo/file.txt', 'utf8')).toBe('after\n')
  })

  test('[B03] thrown partial forward effect remains uncertain after failed rollback', async () => {
    const before = 'before\n'
    const partial = 'partial\n'
    const fs = createMockFs({ files: { '/repo/file.txt': before } })
    let attempts = 0
    fs.conditionalCommit = async () => {
      attempts++
      if (attempts === 1) {
        await fs.writeFile('/repo/file.txt', partial)
        throw new Error('write stopped after a partial effect')
      }
      return { applied: false, actualHash: getExactContentHash(partial) }
    }
    const output = await changeFiles({
      parameters: [
        {
          type: 'file',
          path: 'file.txt',
          content: 'after\n',
          expectedHash: getContentHash(before),
        },
      ],
      cwd: '/repo',
      fs,
    })
    const mutation = fileMutationResultV1Schema.parse(
      output[0]?.type === 'json' ? output[0].value : null,
    )
    expect(attempts).toBe(2)
    expect(getConfirmedAppliedActionsV1(mutation)).toEqual([])
    expect(mutation.actions[0]).toMatchObject({
      outcome: 'rollback_incomplete',
      afterHash: getExactContentHash(partial),
      rollback: { attempted: true, succeeded: false },
    })
    expect(mutation.actions[0]?.forward).toEqual({
      outcome: 'unconfirmed',
      afterHashes: { 'file.txt': getExactContentHash(partial) },
    })
    expect(await fs.readFile('/repo/file.txt', 'utf8')).toBe(partial)
  })

  test('[B03] refused exclusive create cannot delete an identical foreign destination', async () => {
    const fs = createMockFs()
    fs.createFileExclusive = async () => {
      await fs.writeFile('/repo/created.txt', 'after\n')
      throw Object.assign(new Error('foreign creator won'), { code: 'EEXIST' })
    }
    let deletes = 0
    const conditionalDelete = fs.conditionalDelete!.bind(fs)
    fs.conditionalDelete = async (filePath, options) => {
      deletes++
      return conditionalDelete(filePath, options)
    }
    const output = await changeFiles({
      parameters: [
        {
          type: 'file',
          path: 'created.txt',
          content: 'after\n',
          expectedHash: null,
        },
      ],
      cwd: '/repo',
      fs,
    })
    const mutation = fileMutationResultV1Schema.parse(
      output[0]?.type === 'json' ? output[0].value : null,
    )
    expect(mutation.outcome).toBe('not_applied')
    expect(mutation.actions[0]?.forward?.outcome).toBe('not_applied')
    expect(mutation.errors[0]?.code).toBe('already_exists')
    expect(deletes).toBe(0)
    expect(getConfirmedAppliedActionsV1(mutation)).toEqual([])
    expect(await fs.readFile('/repo/created.txt', 'utf8')).toBe('after\n')
  })

  test('[B03] partial move keeps both observed paths without claiming a completed move', async () => {
    const content = 'move me\n'
    const fs = createMockFs({ files: { '/repo/source.txt': content } })
    let attempts = 0
    fs.conditionalMove = async () => {
      attempts++
      if (attempts === 1) {
        await fs.writeFile('/repo/destination.txt', content)
        throw new Error('unlink source failed after destination creation')
      }
      return {
        applied: false,
        actualSourceHash: getExactContentHash(content),
        actualDestinationHash: getExactContentHash(content),
      }
    }
    const output = await changeFiles({
      parameters: [
        {
          type: 'move',
          path: 'source.txt',
          destinationPath: 'destination.txt',
          expectedHash: getContentHash(content),
          destinationExpectedHash: null,
        },
      ],
      cwd: '/repo',
      fs,
    })
    const mutation = fileMutationResultV1Schema.parse(
      output[0]?.type === 'json' ? output[0].value : null,
    )
    expect(attempts).toBe(2)
    expect(getConfirmedAppliedActionsV1(mutation)).toEqual([])
    expect(mutation.actions[0]).toMatchObject({
      outcome: 'rollback_incomplete',
      forward: {
        outcome: 'unconfirmed',
        afterHashes: {
          'source.txt': getExactContentHash(content),
          'destination.txt': getExactContentHash(content),
        },
      },
    })
    expect(await fs.readFile('/repo/source.txt', 'utf8')).toBe(content)
    expect(await fs.readFile('/repo/destination.txt', 'utf8')).toBe(content)
  })

  test('[ABI-M08] coordinates create, delete, and move with expected state', async () => {
    const fs = createMockFs({
      files: {
        '/repo/delete.txt': 'remove me',
        '/repo/source.txt': 'move me',
      },
    })

    const result = await changeFiles({
      parameters: [
        {
          type: 'file',
          path: 'created.txt',
          content: 'created',
          expectedHash: null,
        },
        {
          type: 'delete',
          path: 'delete.txt',
          expectedHash: getContentHash('remove me'),
        },
        {
          type: 'move',
          path: 'source.txt',
          destinationPath: 'moved.txt',
          expectedHash: getContentHash('move me'),
          destinationExpectedHash: null,
        },
      ],
      cwd: '/repo',
      fs,
      capabilityIssuer,
    })

    const mutation = fileMutationResultV1Schema.parse(
      result[0]?.type === 'json' ? result[0].value : null,
    )
    expect(mutation).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'applied',
      actions: [
        expect.objectContaining({
          action: 'create',
          path: 'created.txt',
          afterContent: 'created',
        }),
        expect.objectContaining({
          action: 'delete',
          path: 'delete.txt',
        }),
        expect.objectContaining({
          action: 'move',
          path: 'source.txt',
          destinationPath: 'moved.txt',
          afterContent: 'move me',
          editAnchor: expect.objectContaining({
            startLine: 1,
            endLine: 1,
            contentHash: getContentHash('move me'),
          }),
        }),
      ],
    })
    // A deleted path has no post-state, so it must carry neither content nor
    // a read capability that would authorize editing the removed file.
    const deleteAction = mutation.actions[1]
    expect(deleteAction.afterContent).toBeUndefined()
    expect(deleteAction.editAnchor).toBeUndefined()
    expect(await fs.readFile('/repo/created.txt', 'utf-8')).toBe('created')
    await expect(fs.readFile('/repo/delete.txt', 'utf-8')).rejects.toThrow()
    await expect(fs.readFile('/repo/source.txt', 'utf-8')).rejects.toThrow()
    expect(await fs.readFile('/repo/moved.txt', 'utf-8')).toBe('move me')
  })

  test('[ABI-M08] rejects a stale lifecycle transaction before commit', async () => {
    const fs = createMockFs({ files: { '/repo/delete.txt': 'current' } })
    const result = await changeFiles({
      parameters: [
        {
          type: 'delete',
          path: 'delete.txt',
          expectedHash: getContentHash('stale'),
        },
      ],
      cwd: '/repo',
      fs,
    })
    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'not_applied',
      errors: [expect.objectContaining({ code: 'stale_state' })],
    })
    expect(await fs.readFile('/repo/delete.txt', 'utf-8')).toBe('current')
  })

  test('[ABI-M08] revalidates state after commit authorization', async () => {
    let targetReads = 0
    const fs = createMockFs({
      files: { '/repo/file.txt': 'before' },
      readFileImpl: async (path) => {
        if (path !== '/repo/file.txt') throw new Error('not found')
        targetReads++
        return targetReads === 1 ? 'before' : 'external-change'
      },
    })
    const result = await changeFiles({
      parameters: [
        {
          type: 'file',
          path: 'file.txt',
          content: 'after',
          expectedHash: getContentHash('before'),
        },
      ],
      cwd: '/repo',
      fs,
    })
    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'not_applied',
      errors: [expect.objectContaining({ code: 'stale_state' })],
    })
    expect(targetReads).toBeGreaterThanOrEqual(2)
  })

  test('mandatory mutation policy blocks sensitive and custom-filtered paths', async () => {
    const fs = createMockFs()
    const sensitive = await changeFile({
      parameters: { type: 'file', path: '.env', content: 'SECRET=value' },
      cwd: '/repo',
      fs,
    })
    expect(
      sensitive[0]?.type === 'json' ? sensitive[0].value : null,
    ).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'not_applied',
      // A rejected write to a missing path is still reported as a `create`,
      // not an `update`, so the agent can tell why it was blocked.
      actions: [
        expect.objectContaining({
          action: 'create',
          path: '.env',
          outcome: 'not_applied',
        }),
      ],
      errors: [expect.objectContaining({ code: 'blocked' })],
    })
    const customBlocked = await changeFile({
      parameters: { type: 'file', path: 'blocked.txt', content: 'nope' },
      cwd: '/repo',
      fs,
      fileFilter: (path) => ({
        status: path === 'blocked.txt' ? 'blocked' : 'allow',
      }),
    })
    expect(
      customBlocked[0]?.type === 'json' ? customBlocked[0].value : null,
    ).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'not_applied',
      errors: [expect.objectContaining({ code: 'blocked' })],
    })
    await expect(fs.readFile('/repo/.env', 'utf-8')).rejects.toThrow()
    await expect(fs.readFile('/repo/blocked.txt', 'utf-8')).rejects.toThrow()
  })

  test('successful transactions include an authority-owned verified receipt', async () => {
    const fs = createMockFs({ files: { '/repo/file.txt': 'before' } })
    const result = await changeFiles({
      parameters: [
        {
          type: 'file',
          path: 'file.txt',
          content: 'after',
          expectedHash: getContentHash('before'),
        },
      ],
      cwd: '/repo',
      fs,
      callId: 'tool-call',
    })
    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'applied',
      authorityReceipt: {
        kind: 'commit_receipt',
        callId: 'tool-call',
        status: 'committed',
        finalHashes: { 'file.txt': getContentHash('after') },
      },
    })
  })

  test('[ABI-M08] fails closed when conditional no-clobber move is unavailable', async () => {
    const fs = createMockFs({ files: { '/repo/source.txt': 'move me' } })
    fs.conditionalMove = undefined
    const result = await changeFiles({
      parameters: [
        {
          type: 'move',
          path: 'source.txt',
          destinationPath: 'moved.txt',
          expectedHash: getContentHash('move me'),
          destinationExpectedHash: null,
        },
      ],
      cwd: '/repo',
      fs,
    })
    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'not_applied',
      errors: [expect.objectContaining({ code: 'unsupported' })],
    })
    expect(await fs.readFile('/repo/source.txt', 'utf-8')).toBe('move me')
    await expect(fs.readFile('/repo/moved.txt', 'utf-8')).rejects.toThrow()
  })

  test('records durable begin/commit intents and stamps the transactionId on the receipt', async () => {
    const { broker, cwd, fs, intentLog, close } =
      await createBrokeredTransactionFixture(patchPreimages)
    try {
      const beforeModes = patchChanges.map(
        ({ path }) => statSync(join(cwd, path)).mode & 0o7777,
      )
      const result = await changeFiles({
        parameters: patchChanges,
        cwd,
        fs,
        intentLog,
      })

      const mutation = fileMutationResultV1Schema.parse(
        result[0]?.type === 'json' ? result[0].value : null,
      )
      expect(mutation.outcome).toBe('applied')
      const stampedId = mutation.authorityReceipt?.transactionId
      expect(stampedId).toBeDefined()
      expect(stampedId).toBe(`tx-${mutation.operationId}`)

      const events = intentEvents(intentLog.filePath)
      expect(events.map((event) => event.kind)).toEqual([
        'tx_begin',
        'tx_dispatch',
        'tx_dispatch',
        'tx_commit',
      ])
      expect(events.slice(1, 3).map((event) => event.through)).toEqual([0, 1])
      expect(events[0]).toMatchObject({
        transactionId: stampedId,
        operationId: mutation.operationId,
      })
      // Durable pre-images: every staged path is present, with beforeBytes
      // for updates and none for move destinations.
      const entries = events[0]?.entries as Array<{
        path: string
        beforeHash: string | null
        beforeBytes?: string
        beforeMode?: number
        afterHash?: string | null
      }>
      expect(entries).toMatchObject([
        {
          path: 'src/one.ts',
          beforeHash: getExactContentHash('const one = 1\n'),
          beforeBytes: 'const one = 1\n',
          ...(process.platform === 'win32' ? {} : { beforeMode: beforeModes[0] }),
          afterHash: getExactContentHash('const one = 2\n'),
        },
        {
          path: 'src/two.ts',
          beforeHash: getExactContentHash('const two = 1\n'),
          beforeBytes: 'const two = 1\n',
          ...(process.platform === 'win32' ? {} : { beforeMode: beforeModes[1] }),
          afterHash: getExactContentHash('const two = 2\n'),
        },
      ])
      expect(events[3]).toMatchObject({ transactionId: stampedId })
      expect(await broker.listReceipts()).toMatchObject(
        patchChanges.map(({ path }, index) => ({
          path,
          action: 'commit',
          state: 'committed',
          receiptId: events[index + 1]?.actionId,
          correlation: {
            transactionId: stampedId,
            actionId: events[index + 1]?.actionId,
            from: index,
            through: index,
          },
        })),
      )
      expect(await fs.readFile(join(cwd, 'src/one.ts'), 'utf8')).toBe(
        'const one = 2\n',
      )
      expect(await fs.readFile(join(cwd, 'src/two.ts'), 'utf8')).toBe(
        'const two = 2\n',
      )
    } finally {
      close()
    }
  })

  test('records a durable abort after a rolled-back multi-file commit', async () => {
    const { broker, cwd, fs, intentLog, close } =
      await createBrokeredTransactionFixture(patchPreimages)
    try {
      const commit = fs.conditionalCommit!
      let injected = 0
      fs.conditionalCommit = async (file, bytes, options) => {
        if (String(file) === join(cwd, 'src/two.ts')) {
          injected++
          throw new Error('disk full')
        }
        return commit(file, bytes, options)
      }
      const result = await changeFiles({
        parameters: patchChanges,
        cwd,
        fs,
        intentLog,
      })

      const mutation = fileMutationResultV1Schema.parse(
        result[0]?.type === 'json' ? result[0].value : null,
      )
      expect(injected).toBe(1)
      expect(mutation.outcome).toBe('unconfirmed')
      expect(mutation.errors[0]).toMatchObject({
        code: 'io_error',
        message: 'disk full',
      })
      expect(mutation.actions.map((action) => action.outcome)).toEqual([
        'rolled_back',
        'unconfirmed',
      ])
      expect(mutation.authorityReceipt?.status).toBe('rolled_back')
      const transactionId = mutation.authorityReceipt?.transactionId
      expect(transactionId).toBeDefined()
      for (const [path, preimage] of Object.entries(patchPreimages)) {
        expect(await fs.readFile(join(cwd, path), 'utf8')).toBe(preimage)
      }
      expect(await broker.listReceipts()).toMatchObject([
        {
          path: 'src/one.ts',
          state: 'committed',
          correlation: { transactionId },
        },
        {
          path: 'src/one.ts',
          state: 'committed',
          afterHash: getExactContentHash(patchPreimages['src/one.ts']),
        },
      ])

      const events = intentEvents(intentLog.filePath)
      expect(events.map((event) => event.kind)).toEqual([
        'tx_begin',
        'tx_dispatch',
        'tx_dispatch',
        'tx_recovery_required',
        'tx_abort',
      ])
      expect(events[4]).toMatchObject({ transactionId })
    } finally {
      close()
    }
  })

  test('a broker-backed group stops at a same-byte forward reply without a matching broker receipt', async () => {
    const { broker, cwd, fs, intentLog, close } =
      await createBrokeredTransactionFixture({
        'a.txt': 'before A\n',
        'b.txt': 'before B\r\n',
        'c.txt': 'before C\n',
      })
    try {
      const a = join(cwd, 'a.txt')
      const b = join(cwd, 'b.txt')
      const c = join(cwd, 'c.txt')
      const commit = fs.conditionalCommit!
      const attempts: string[] = []
      fs.conditionalCommit = async (file, bytes, options) => {
        attempts.push(String(file))
        if (String(file) === b) {
          // The real adapter is registered, but this action bypasses its
          // broker. The expected bytes and an applied reply cannot prove it.
          writeFileSync(b, 'after B\n')
          return { applied: true }
        }
        return commit(file, bytes, options)
      }
      const output = await changeFiles({
        cwd,
        fs,
        intentLog,
        parameters: [
          {
            type: 'file',
            path: 'a.txt',
            content: 'after A\n',
            expectedHash: getContentHash('before A\n'),
          },
          {
            type: 'file',
            path: 'b.txt',
            content: 'after B\n',
            expectedHash: getContentHash('before B\r\n'),
          },
          {
            type: 'file',
            path: 'c.txt',
            content: 'after C\n',
            expectedHash: getContentHash('before C\n'),
          },
        ],
      })
      const mutation = fileMutationResultV1Schema.parse(
        output[0]?.type === 'json' ? output[0].value : null,
      )
      expect(mutation.outcome).toBe('rollback_incomplete')
      const transactionId = mutation.authorityReceipt?.transactionId
      expect(transactionId).toBeDefined()
      expect(
        mutation.authorityReceipt?.actions.map(({ status }) => status),
      ).toEqual(['rolled_back', 'rollback_failed', 'not_started'])
      expect(mutation.actions[1]?.forward?.outcome).toBe('unconfirmed')
      expect(getConfirmedAppliedActionsV1(mutation)).toEqual([])
      expect(attempts).toEqual([a, b])
      expect([a, b, c].map((file) => readFileSync(file, 'utf8'))).toEqual([
        'before A\n',
        'after B\n',
        'before C\n',
      ])
      expect(intentEvents(intentLog.filePath).map(({ kind }) => kind)).toEqual([
        'tx_begin',
        'tx_dispatch',
        'tx_dispatch',
        'tx_recovery_required',
      ])
      const receipts = await broker.listReceipts()
      expect(receipts.map(({ path }) => path)).toEqual(['a.txt', 'a.txt'])
      const recover = () =>
        recoverAndRevertInterruptedTransactions({ cwd, fs, intentLog })
      expect(await recover()).toMatchObject({
        ok: false,
        status: 'recovery_required',
        transactionIds: [transactionId],
        revertedPaths: 0,
      })
      expect(readFileSync(b, 'utf8')).toBe('after B\n')
      writeFileSync(b, 'before B\r\n')
      expect(await recover()).toMatchObject({
        ok: true,
        revertedTransactions: 1,
        revertedPaths: 0,
      })
      expect(await broker.listReceipts()).toEqual(receipts)
    } finally {
      close()
    }
  })

  test('single-file transactions skip the durable intent log', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'openbuff-tx-wiring-'))
    try {
      const intentLog = createTransactionIntentLogForWorkspace({
        stateDir,
        cwd: '/repo',
      })
      const fs = createMockFs({ files: { '/repo/file.txt': 'before' } })

      const result = await changeFiles({
        parameters: [
          {
            type: 'file',
            path: 'file.txt',
            content: 'after',
            expectedHash: getContentHash('before'),
          },
        ],
        cwd: '/repo',
        fs,
        intentLog,
      })

      // No intent events were written for a single-file transaction, so the
      // receipt carries NO transactionId: the CommitReceiptV1 field documents
      // a durable transaction-intent id, not an operation-scoped alias.
      expect(existsSync(intentLog.filePath)).toBe(false)
      const mutation = fileMutationResultV1Schema.parse(
        result[0]?.type === 'json' ? result[0].value : null,
      )
      expect(mutation.authorityReceipt?.transactionId).toBeUndefined()
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  test('refuses a multi-file commit when durable intent admission fails', async () => {
    const { broker, cwd, fs, intentLog, close } =
      await createBrokeredTransactionFixture(patchPreimages)
    const admission = spyOn(intentLog, 'beginTransaction').mockResolvedValue({
      ok: false,
      error: 'disk exploded',
    })
    try {
      const result = await changeFiles({
        parameters: patchChanges,
        cwd,
        fs,
        intentLog,
      })
      const mutation = fileMutationResultV1Schema.parse(
        result[0]?.type === 'json' ? result[0].value : null,
      )
      expect(admission).toHaveBeenCalledTimes(1)
      expect(mutation).toMatchObject({
        outcome: 'not_applied',
        errors: [
          expect.objectContaining({
            code: 'io_error',
            message: expect.stringContaining('disk exploded'),
          }),
        ],
      })
      expect(mutation.authorityReceipt?.transactionId).toBeUndefined()
      expect(await broker.listReceipts()).toEqual([])
      for (const [path, preimage] of Object.entries(patchPreimages)) {
        expect(await fs.readFile(join(cwd, path), 'utf8')).toBe(preimage)
      }
    } finally {
      admission.mockRestore()
      close()
    }
  })

  test('a durable multi-file create establishes missing parent directories', async () => {
    const { cwd, fs, intentLog, close } = await createBrokeredTransactionFixture({
      'existing.ts': 'export {}\n',
    })
    try {
      const paths = [
        'lib/cms-pages/home.ts',
        'lib/cms-pages/about.ts',
        'models/deep/nested/SiteContent.ts',
      ]
      const result = await changeFiles({
        parameters: paths.map((path) => ({
          type: 'file',
          path,
          content: `export const id = '${path}'\n`,
          expectedHash: null,
        })),
        cwd,
        fs,
        intentLog,
      })
      const mutation = fileMutationResultV1Schema.parse(
        result[0]?.type === 'json' ? result[0].value : null,
      )
      expect(mutation.outcome).toBe('applied')
      for (const path of paths) {
        expect(readFileSync(join(cwd, path), 'utf8')).toBe(
          `export const id = '${path}'\n`,
        )
      }
    } finally {
      close()
    }
  })

  test('a durable multi-file move establishes a missing destination directory', async () => {
    const { cwd, fs, intentLog, close } = await createBrokeredTransactionFixture({
      'src/a.ts': 'a\n',
      'src/b.ts': 'b\n',
    })
    try {
      const result = await changeFiles({
        parameters: [
          {
            type: 'move',
            path: 'src/a.ts',
            destinationPath: 'moved/new/a.ts',
            expectedHash: getContentHash('a\n'),
            destinationExpectedHash: null,
          },
          {
            type: 'delete',
            path: 'src/b.ts',
            expectedHash: getContentHash('b\n'),
          },
        ],
        cwd,
        fs,
        intentLog,
      })
      const mutation = fileMutationResultV1Schema.parse(
        result[0]?.type === 'json' ? result[0].value : null,
      )
      expect(mutation.outcome).toBe('applied')
      expect(readFileSync(join(cwd, 'moved/new/a.ts'), 'utf8')).toBe('a\n')
      expect(existsSync(join(cwd, 'src/a.ts'))).toBe(false)
    } finally {
      close()
    }
  })

  test('a create whose parent path is occupied by a file fails non-retryably so the agent cannot loop', async () => {
    const { cwd, fs, intentLog, close } = await createBrokeredTransactionFixture({
      'lib/cms-pages': 'i am a file, not a directory\n',
    })
    try {
      const result = await changeFiles({
        parameters: [
          {
            type: 'file',
            path: 'lib/cms-pages/home.ts',
            content: 'a\n',
            expectedHash: null,
          },
          {
            type: 'file',
            path: 'lib/other.ts',
            content: 'b\n',
            expectedHash: null,
          },
        ],
        cwd,
        fs,
        intentLog,
      })
      const mutation = fileMutationResultV1Schema.parse(
        result[0]?.type === 'json' ? result[0].value : null,
      )
      expect(mutation.outcome).toBe('not_applied')
      expect(mutation.errors).toEqual([
        expect.objectContaining({ retryable: false }),
      ])
      expect(existsSync(join(cwd, 'lib/other.ts'))).toBe(false)
    } finally {
      close()
    }
  })

  test.each(['log', 'directory'] as const)(
    'refuses before file effects when the intent %s fsync fails',
    async (syncTarget) => {
      if (syncTarget === 'directory' && process.platform !== 'linux') return
      const { broker, cwd, fs, intentLog, stateDir, close } =
        await createBrokeredTransactionFixture(patchPreimages)
      const syncPath = syncTarget === 'directory' ? stateDir : intentLog.filePath
      try {
        const probe = await open(join(stateDir, 'probe'), 'w')
        const prototype = Object.getPrototypeOf(probe) as FileHandle
        const sync = prototype.sync
        await probe.close()
        let injected = 0
        const save = spyOn(prototype, 'sync').mockImplementation(async function (
          this: FileHandle,
        ) {
          if (existsSync(syncPath)) {
            const expected = statSync(syncPath, { bigint: true })
            const actual = await this.stat({ bigint: true })
            if (actual.dev === expected.dev && actual.ino === expected.ino) {
              injected++
              throw new Error('intent fsync fault')
            }
          }
          await sync.call(this)
        })
        try {
          const result = await changeFiles({
            parameters: patchChanges,
            cwd,
            fs,
            intentLog,
          })
          expect(injected).toBeGreaterThan(0)
          expect(
            result[0]?.type === 'json' ? result[0].value : null,
          ).toMatchObject({
            outcome: 'not_applied',
            errors: [
              expect.objectContaining({
                code: 'io_error',
                message: expect.stringContaining('intent fsync fault'),
              }),
            ],
          })
          expect(await broker.listReceipts()).toEqual([])
          for (const [path, preimage] of Object.entries(patchPreimages)) {
            expect(await fs.readFile(join(cwd, path), 'utf8')).toBe(preimage)
          }
        } finally {
          save.mockRestore()
        }
      } finally {
        close()
      }
    },
  )

  test('refuses an otherwise valid group with more than 8 MiB of pre-images before any file effects', async () => {
    const before = 'é'.repeat((9 * 1024 * 1024) / 4)
    const paths = ['one.txt', 'two.txt']
    const { broker, cwd, fs, intentLog, close } =
      await createBrokeredTransactionFixture({
        'one.txt': before,
        'two.txt': before,
      })
    try {
      const changes = paths.map((path) => ({
        type: 'file',
        path,
        content: 'after',
        expectedHash: getContentHash(before),
      }))
      const result = await changeFiles({ parameters: changes, cwd, fs, intentLog })
      expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
        outcome: 'not_applied',
        errors: [
          expect.objectContaining({
            code: 'resource_limit',
            recovery: 'split_transaction',
            message: expect.stringContaining('intent-log cap'),
          }),
        ],
      })
      for (const path of paths) {
        expect(await fs.readFile(join(cwd, path), 'utf8')).toBe(before)
      }
      expect(existsSync(intentLog.filePath)).toBe(false)
      expect(await broker.listReceipts()).toEqual([])
    } finally {
      close()
    }
  })

  test('an abort mid-commit stops the loop, rolls back applied changes, and reports a cancelled outcome', async () => {
    const files: Record<string, string> = {
      '/repo/src/one.ts': 'const one = 1\n',
      '/repo/src/two.ts': 'const two = 1\n',
      '/repo/src/three.ts': 'const three = 1\n',
    }
    const fs = createMockFs({ files })
    const conditionalCommit = fs.conditionalCommit!.bind(fs)
    // Abort right after the FIRST per-change commit lands, so the recheck
    // before the SECOND commit must stop the loop with one file applied.
    let commits = 0
    const controller = new AbortController()
    fs.conditionalCommit = async (filePath, data, options) => {
      // The shared rollback path also goes through conditionalCommit to
      // restore the applied change, so only commits made before the abort
      // count as forward transaction commits.
      const wasAborted = controller.signal.aborted
      const result = await conditionalCommit(filePath, data, options)
      if (!wasAborted) {
        commits += 1
        if (commits === 1) controller.abort()
      }
      return result
    }

    const result = await changeFiles({
      parameters: [
        {
          type: 'patch',
          path: 'src/one.ts',
          content: '@@ -1,1 +1,1 @@\n-const one = 1\n+const one = 2\n',
        },
        {
          type: 'patch',
          path: 'src/two.ts',
          content: '@@ -1,1 +1,1 @@\n-const two = 1\n+const two = 2\n',
        },
        {
          type: 'patch',
          path: 'src/three.ts',
          content: '@@ -1,1 +1,1 @@\n-const three = 1\n+const three = 2\n',
        },
      ],
      cwd: '/repo',
      fs,
      signal: controller.signal,
    })

    const mutation = fileMutationResultV1Schema.parse(
      result[0]?.type === 'json' ? result[0].value : null,
    )
    // The applied changes were rolled back through the shared in-memory
    // rollback path, so the outcome is the structured rolled_back shape —
    // with a 'cancelled' error naming the abort, not an io_error.
    expect(mutation.outcome).toBe('rolled_back')
    expect(mutation.errors).toEqual([
      expect.objectContaining({ code: 'cancelled' }),
    ])
    expect(mutation.authorityReceipt).toMatchObject({ status: 'rolled_back' })
    // Exactly ONE change committed before the abort stopped the loop.
    expect(commits).toBe(1)
    // The rollback restored the already-applied change and the remaining
    // changes were never applied.
    expect(files['/repo/src/one.ts']).toBe('const one = 1\n')
    expect(files['/repo/src/two.ts']).toBe('const two = 1\n')
    expect(files['/repo/src/three.ts']).toBe('const three = 1\n')
  })

  test('[B05] rejects raw-only drift before single or transaction staging', async () => {
    const observed = 'a\nb\n'
    for (const current of ['a\r\nb\r\n', '\uFEFFa\nb\n']) {
      const fs = createMockFs({ files: { '/repo/a.txt': current } })
      let commits = 0
      const commit = fs.conditionalCommit!
      fs.conditionalCommit = async (...args) => {
        commits++
        return commit(...args)
      }
      const parameters = {
        type: 'file' as const,
        path: 'a.txt',
        content: 'updated\n',
        expectedHash: getObservationContentHash(observed),
        expectedRawHash: getExactContentHash(observed),
      }
      for (const output of [
        await changeFile({ parameters, cwd: '/repo', fs, capabilityIssuer }),
        await changeFiles({
          parameters: [parameters],
          cwd: '/repo',
          fs,
          capabilityIssuer,
        }),
      ]) {
        expect(
          output[0]?.type === 'json' ? output[0].value : null,
        ).toMatchObject({
          outcome: 'not_applied',
          errors: [expect.objectContaining({ code: 'stale_state' })],
        })
      }
      expect(commits).toBe(0)
      expect(await fs.readFile('/repo/a.txt', 'utf8')).toBe(current)
    }
  })

  test('[B05] byte-returning transaction preimages preserve BOM through move and delete', async () => {
    const raw = '\uFEFFa\r\nb\nc\rlast\n'
    const fs = createMockFs({
      files: { '/repo/move.txt': raw, '/repo/delete.txt': raw },
    })
    returnRawBytes(fs)
    const result = await changeFiles({
      parameters: [
        {
          type: 'move',
          path: 'move.txt',
          destinationPath: 'moved.txt',
          expectedHash: getObservationContentHash(raw),
          destinationExpectedHash: null,
        },
        {
          type: 'delete',
          path: 'delete.txt',
          expectedHash: getObservationContentHash(raw),
        },
      ],
      cwd: '/repo',
      fs,
      capabilityIssuer,
    })
    const value = fileMutationResultV1Schema.parse(
      result[0].type === 'json' ? result[0].value : null,
    )
    expect(value.outcome).toBe('applied')
    expect(
      Buffer.from(await fs.readFile('/repo/moved.txt')).equals(
        Buffer.from(raw),
      ),
    ).toBe(true)
    expect(value.actions[0]).toMatchObject({
      beforeHash: getExactContentHash(raw),
      afterHash: getExactContentHash(raw),
      afterContent: raw,
      editAnchor: {
        rawBasis: { scope: 'whole', includesBom: true, documentBom: 'utf8' },
      },
    })
    await expect(fs.readFile('/repo/move.txt')).rejects.toThrow()
    await expect(fs.readFile('/repo/delete.txt')).rejects.toThrow()
  })

  test('[B05] failed later commits roll back the exact byte-returning BOM preimage', async () => {
    const raw = '\uFEFFa\r\nb\nc\rlast\n'
    const fs = createMockFs({
      files: { '/repo/a.txt': raw, '/repo/b.txt': 'before\n' },
    })
    returnRawBytes(fs)
    const commit = fs.conditionalCommit!
    let rejected = false
    fs.conditionalCommit = async (...args) => {
      if (String(args[0]) === '/repo/b.txt' && !rejected) {
        rejected = true
        throw new Error('forced later failure')
      }
      return commit(...args)
    }
    const output = await changeFiles({
      parameters: [
        {
          type: 'file',
          path: 'a.txt',
          content: '\uFEFFupdated\r\nb\nc\rlast\n',
          expectedHash: getObservationContentHash(raw),
          expectedRawHash: getExactContentHash(raw),
        },
        {
          type: 'file',
          path: 'b.txt',
          content: 'after\n',
          expectedHash: getContentHash('before\n'),
          expectedRawHash: getExactContentHash('before\n'),
        },
      ],
      cwd: '/repo',
      fs,
      capabilityIssuer,
    })
    const value = fileMutationResultV1Schema.parse(
      output[0].type === 'json' ? output[0].value : null,
    )
    expect(value.outcome).toBe('unconfirmed')
    expect(value.actions.map((action) => action.outcome)).toEqual([
      'rolled_back',
      'unconfirmed',
    ])
    expect(
      fileMutationResultV1Schema.safeParse({
        ...value,
        authorityReceipt: undefined,
        authorityTier: null,
        receiptId: undefined,
      }).success,
    ).toBe(false)
    expect(value.freshCapabilities).toEqual([])
    expect(
      Buffer.from(await fs.readFile('/repo/a.txt')).equals(Buffer.from(raw)),
    ).toBe(true)
    expect(value.authorityReceipt?.actions[0]).toMatchObject({
      beforeHash: getExactContentHash(raw),
      afterHash: getExactContentHash(raw),
      status: 'rolled_back',
    })
  })

  test('[B05] invalid string source or replacement grants no text mutation authority', async () => {
    const fs = createMockFs({ files: { '/repo/a.txt': '\ud800' } })
    const result = await changeFile({
      parameters: { type: 'file', path: 'a.txt', content: 'valid' },
      cwd: '/repo',
      fs,
      capabilityIssuer,
    })
    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      outcome: 'not_applied',
      freshCapabilities: [],
    })
    expect(await fs.readFile('/repo/a.txt', 'utf8')).toBe('\ud800')
    const emptyFs = createMockFs()
    const invalid = await changeFile({
      parameters: {
        type: 'file',
        path: 'a.txt',
        content: '\ud800',
        expectedRawHash: null,
      },
      cwd: '/repo',
      fs: emptyFs,
      capabilityIssuer,
    })
    expect(invalid[0]?.type === 'json' ? invalid[0].value : null).toMatchObject(
      { outcome: 'not_applied', freshCapabilities: [] },
    )
    await expect(emptyFs.readFile('/repo/a.txt')).rejects.toThrow()
  })

  test('returns a structured resource-limit result for oversized transactions', async () => {
    const fs = createMockFs()
    const result = await changeFiles({
      parameters: Array.from(
        { length: MAX_FILE_CHANGES_PER_TRANSACTION + 1 },
        (_, index) => ({
          type: 'file' as const,
          path: `file-${index}.txt`,
          content: 'x',
          expectedHash: null,
        }),
      ),
      cwd: '/repo',
      fs,
    })
    expect(result[0]?.type === 'json' ? result[0].value : null).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'not_applied',
      errors: [
        expect.objectContaining({
          code: 'resource_limit',
          recovery: 'split_transaction',
        }),
      ],
    })
  })
})
