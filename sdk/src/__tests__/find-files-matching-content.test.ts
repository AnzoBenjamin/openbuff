import { createRgJsonMatch } from '@codebuff/common/testing/mocks'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { findFilesMatchingContent as executeSearch } from '../tools/find-files-matching-content'

import {
  createSearchExecutionFixture,
  createSearchMockChild,
  searchMockChildClosed,
  waitForSearchSpawn,
} from './fixtures/search-execution'

import type { MockChildProcess } from '@codebuff/common/testing/mocks'

function getValue(result: Awaited<ReturnType<typeof executeSearch>>) {
  const value = result[0].value as
    | {
        files: string[]
        count: number
        truncated?: boolean
        groups?: { file: string; matchCount: number; symbols: string[] }[]
        message: string
      }
    | { errorMessage: string }
  if ('errorMessage' in value) {
    throw new Error(value.errorMessage)
  }
  return value
}

describe('findFilesMatchingContent', () => {
  let mockSpawn: ReturnType<typeof mock>
  let mockProcess: MockChildProcess
  let fixture: Awaited<ReturnType<typeof createSearchExecutionFixture>>
  let expectedSpawnCount = 0
  const findFilesMatchingContent = (
    input: Parameters<typeof executeSearch>[0],
  ) => {
    if (searchMockChildClosed(mockProcess))
      mockProcess = createSearchMockChild()
    expectedSpawnCount = mockSpawn.mock.calls.length + 1
    return executeSearch({
      ...input,
      executionContext: fixture.context(input.signal),
    })
  }
  const waitForSpawn = () =>
    waitForSearchSpawn(() => mockSpawn.mock.calls.length >= expectedSpawnCount)
  let projectPath: string

  beforeEach(async () => {
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'ffc-'))
    mockProcess = createSearchMockChild()
    mockSpawn = mock(() => mockProcess)
    fixture = await createSearchExecutionFixture({
      projectPath: projectPath,
      spawn: (command, argv, options) => mockSpawn(command, argv, options),
    })
  })

  afterEach(async () => {
    await fixture.close()
    mock.restore()
    fs.rmSync(projectPath, { recursive: true, force: true })
  })

  it('returns unique file paths from ripgrep files-with-matches output', async () => {
    const searchPromise = findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
      maxFiles: 2,
    })

    await waitForSpawn()
    mockProcess.stdout.emit(
      'data',
      Buffer.from('src/a.ts\nsrc/b.ts\nsrc/a.ts\nsrc/c.ts\n'),
    )
    mockProcess.emit('close', 0)

    const value = getValue(await searchPromise)
    expect(value.files).toEqual(['src/a.ts', 'src/b.ts'])
    expect(value.count).toBe(2)
    expect(value.truncated).toBe(true)
    expect(value.message).toContain('Found 2 unique file(s)')

    const args = mockSpawn.mock.calls[0][1] as string[]
    expect(args).toContain('-l')
    expect(args).toContain('needle')
  })

  it('filters mandatory-sensitive paths from files-only results', async () => {
    const searchPromise = findFilesMatchingContent({
      projectPath,
      pattern: 'token',
    })
    await waitForSpawn()
    mockProcess.stdout.emit(
      'data',
      Buffer.from('.env\nsrc/config.ts\nid_ed25519\n'),
    )
    mockProcess.emit('close', 0)

    expect(getValue(await searchPromise).files).toEqual(['src/config.ts'])
  })

  it('allows cwd values outside the project root', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffc-outside-'))
    try {
      const searchPromise = findFilesMatchingContent({
        projectPath,
        pattern: 'needle',
        cwd: outsideDir,
      })

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from('src/config.ts\n'))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      expect(result[0].type).toBe('json')
      const value = result[0].value as { errorMessage?: string }
      expect(value.errorMessage).toBeUndefined()
      expect(mockSpawn).toHaveBeenCalled()
      const spawnOptions = mockSpawn.mock.calls[0]![2] as { cwd: string }
      expect(spawnOptions.cwd).toBe(fs.realpathSync.native(outsideDir))
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('coerces a file passed as cwd into a single-file search path', async () => {
    fs.writeFileSync(path.join(projectPath, 'package.json'), '{}')

    const searchPromise = findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
      cwd: 'package.json',
    })

    await waitForSpawn()
    mockProcess.stdout.emit('data', Buffer.from('package.json\n'))
    mockProcess.emit('close', 0)

    const result = await searchPromise
    const value = result[0].value as { errorMessage?: string; files?: string[] }
    expect(value.errorMessage).toBeUndefined()
    expect(mockSpawn).toHaveBeenCalled()
    const spawnArgs = mockSpawn.mock.calls[0]![1] as string[]
    const spawnOptions = mockSpawn.mock.calls[0]![2] as { cwd: string }
    expect(spawnOptions.cwd).toBe(fs.realpathSync.native(projectPath))
    const pathArgs = spawnArgs.slice(spawnArgs.indexOf('--') + 2)
    expect(pathArgs).toContain('package.json')
    expect(pathArgs).not.toContain('.')
  })

  it('follows cwd symlinks that escape the project root', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffc-outside-'))
    try {
      fs.symlinkSync(outsideDir, path.join(projectPath, 'outside-link'), 'dir')

      const searchPromise = findFilesMatchingContent({
        projectPath,
        pattern: 'needle',
        cwd: 'outside-link',
      })

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from('src/config.ts\n'))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = result[0].value as { errorMessage?: string }
      expect(value.errorMessage).toBeUndefined()
      expect(mockSpawn).toHaveBeenCalled()
      const spawnOptions = mockSpawn.mock.calls[0]![2] as { cwd: string }
      expect(spawnOptions.cwd).toBe(fs.realpathSync.native(outsideDir))
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('allows only safe ripgrep flags', async () => {
    const searchPromise = findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
      flags: '-i -g "*.ts" -g "-*.ts" --type ts',
    })

    await waitForSpawn()
    mockProcess.stdout.emit('data', Buffer.from('src/a.ts\n'))
    mockProcess.emit('close', 0)

    const value = getValue(await searchPromise)
    expect(value.files).toEqual(['src/a.ts'])
    const args = mockSpawn.mock.calls[0][1] as string[]
    expect(args).toContain('-i')
    expect(args).toContain('-g')
    expect(args).toContain('*.ts')
    expect(args).toContain('-*.ts')
    expect(args).toContain('--type')
    expect(args).toContain('ts')
  })

  it('repairs one accidental outer quote layer around combined flags', async () => {
    for (const flags of ["'-t ts -g src/**'", '"-t ts -g src/**"']) {
      const searchPromise = findFilesMatchingContent({
        projectPath,
        pattern: 'needle',
        flags,
      })

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from('src/a.ts\n'))
      mockProcess.emit('close', 0)

      await searchPromise
      const args = mockSpawn.mock.calls.at(-1)![1] as string[]
      expect(args).toEqual(expect.arrayContaining(['-t', 'ts', '-g', 'src/**']))
    }
  })

  it('accepts structured argv flag tokens', async () => {
    const searchPromise = findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
      flags: ['-t', 'ts', '-g', 'src/**'],
    })

    await waitForSpawn()
    mockProcess.stdout.emit('data', Buffer.from('src/a.ts\n'))
    mockProcess.emit('close', 0)

    await searchPromise
    const args = mockSpawn.mock.calls[0][1] as string[]
    expect(args).toEqual(expect.arrayContaining(['-t', 'ts', '-g', 'src/**']))
  })

  it('ignores redundant line-number flags while preserving safe flags', async () => {
    for (const flags of ['-n -i', ['--line-number', '-g', '*.ts']]) {
      const searchPromise = findFilesMatchingContent({
        projectPath,
        pattern: 'needle',
        flags,
      })

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from('src/a.ts\n'))
      mockProcess.emit('close', 0)

      await searchPromise
      const args = mockSpawn.mock.calls.at(-1)![1] as string[]
      expect(args).not.toContain('-n')
      expect(args).not.toContain('--line-number')
      if (Array.isArray(flags)) {
        expect(args).toEqual(expect.arrayContaining(['-g', '*.ts']))
      } else {
        expect(args).toContain('-i')
      }
    }
  })

  it('expands combined short flags like -ni into safe individual switches', async () => {
    for (const flags of ['-ni', ['-ni']]) {
      const searchPromise = findFilesMatchingContent({
        projectPath,
        pattern: 'needle',
        flags,
      })

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from('src/a.ts\n'))
      mockProcess.emit('close', 0)

      await searchPromise
      const args = mockSpawn.mock.calls.at(-1)![1] as string[]
      // -n is a no-op (line numbers are managed by the tool); -i must remain.
      expect(args).toContain('-i')
      expect(args).not.toContain('-ni')
    }
  })

  it('rejects invert-match and count output flags that change line shape', async () => {
    // -c/--count-matches would turn -l path lines into "path:N" and poison
    // path parsing; -v is also an output-shape changer rejected for both tools.
    for (const flags of ['-v', ['-v'], '-c', ['--count-matches']]) {
      const result = await findFilesMatchingContent({
        projectPath,
        pattern: 'needle',
        flags,
      })

      const value = result[0].value as { errorMessage: string }
      expect(value.errorMessage).toContain('Unsupported ripgrep flag')
      expect(mockSpawn).not.toHaveBeenCalled()
    }
  })

  it('applies host fileFilter to files-only and groupBySymbol match paths', async () => {
    const fileFilter = (filePath: string) => ({
      status: filePath.includes('blocked')
        ? ('blocked' as const)
        : ('allow' as const),
    })

    const filesOnlyPromise = findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
      fileFilter,
    })
    await waitForSpawn()
    mockProcess.stdout.emit(
      'data',
      Buffer.from('src/blocked.ts\nsrc/allowed.ts\n'),
    )
    mockProcess.emit('close', 0)
    expect(getValue(await filesOnlyPromise).files).toEqual(['src/allowed.ts'])

    mockProcess = createSearchMockChild()
    mockSpawn = mock(() => mockProcess)

    const groupedPromise = findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
      groupBySymbol: true,
      fileFilter,
    })
    await waitForSpawn()
    mockProcess.stdout.emit(
      'data',
      Buffer.from(
        [
          createRgJsonMatch('src/blocked.ts', 1, 'needle'),
          createRgJsonMatch('src/allowed.ts', 1, 'needle'),
        ].join('\n'),
      ),
    )
    mockProcess.emit('close', 0)
    expect(getValue(await groupedPromise).files).toEqual(['src/allowed.ts'])
  })

  it('still rejects dangerous flags after outer-quote repair', async () => {
    const result = await findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
      flags: "'--exec rm -rf /'",
    })

    const value = result[0].value as { errorMessage: string }
    expect(value.errorMessage).toContain('Unsupported ripgrep flag')
    expect(mockSpawn).not.toHaveBeenCalled()
  })

  it('still rejects dangerous flags passed as structured argv tokens', async () => {
    const result = await findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
      flags: ['--exec', 'rm', '-rf', '/'],
    })

    const value = result[0].value as { errorMessage: string }
    expect(value.errorMessage).toContain('Unsupported ripgrep flag')
    expect(mockSpawn).not.toHaveBeenCalled()
  })

  it('recovers a stringified argv array of safe flags', async () => {
    const searchPromise = findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
      flags: '[--type-not, ts]',
    })

    await waitForSpawn()
    mockProcess.stdout.emit('data', Buffer.from('src/a.py\n'))
    mockProcess.emit('close', 0)

    await searchPromise
    const args = mockSpawn.mock.calls[0][1] as string[]
    expect(args).toEqual(expect.arrayContaining(['--type-not', 'ts']))
    expect(args).not.toContain('[--type-not,')
  })

  it('still rejects dangerous flags inside a stringified argv array', async () => {
    const result = await findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
      flags: '[--exec, rm, -rf, /]',
    })

    const value = result[0].value as { errorMessage: string }
    expect(value.errorMessage).toContain('Unsupported ripgrep flag')
    expect(mockSpawn).not.toHaveBeenCalled()
  })

  it('preserves spaces inside a quoted glob value', async () => {
    const searchPromise = findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
      flags: "-g 'src/legal docs/**'",
    })

    await waitForSpawn()
    mockProcess.stdout.emit('data', Buffer.from('src/legal docs/a.ts\n'))
    mockProcess.emit('close', 0)

    await searchPromise
    const args = mockSpawn.mock.calls[0][1] as string[]
    expect(args).toContain('src/legal docs/**')
  })

  it('explains how to recover from malformed quoting', async () => {
    const result = await findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
      flags: "-g '*.ts",
    })

    const value = result[0].value as { errorMessage: string }
    expect(value.errorMessage).toContain("unterminated ' quote")
    expect(value.errorMessage).toContain('pass argv tokens')
    expect(value.errorMessage).toContain('Do not embed an extra quote pair')
    expect(mockSpawn).not.toHaveBeenCalled()
  })

  it('rejects unsafe ripgrep flags', async () => {
    const result = await findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
      flags: '--files /tmp',
    })

    const value = result[0].value as { errorMessage: string }
    expect(value.errorMessage).toContain('Unsupported ripgrep flag')
    expect(mockSpawn).not.toHaveBeenCalled()
  })

  it('surfaces ripgrep errors instead of returning empty success', async () => {
    const searchPromise = findFilesMatchingContent({
      projectPath,
      pattern: '[invalid',
    })

    await waitForSpawn()
    mockProcess.stderr.emit(
      'data',
      Buffer.from('regex parse error: unclosed character class'),
    )
    mockProcess.emit('close', 2)

    const value = (await searchPromise)[0].value as { errorMessage: string }
    expect(value.errorMessage).toContain('ripgrep exited with code 2')
    expect(value.errorMessage).toContain('regex parse error')
  })

  it('returns an error result when spawning ripgrep throws synchronously', async () => {
    mockSpawn = mock(() => {
      throw new Error('spawn rg failed')
    })

    const result = await findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
    })

    const value = result[0].value as { errorMessage: string }
    expect(value.errorMessage).toContain('spawn rg failed')
    await waitForSpawn()
    expect(mockSpawn).toHaveBeenCalledTimes(1)
  })

  it('returns an error result when the ripgrep child emits an error', async () => {
    const searchPromise = findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
    })

    await waitForSpawn()
    mockProcess.emit('error', new Error('rg runtime failed'))

    const value = (await searchPromise)[0].value as { errorMessage: string }
    expect(value.errorMessage).toContain('Failed to execute ripgrep')
    expect(value.errorMessage).toContain('rg runtime failed')
    expect(value.errorMessage).toContain('CODEBUFF_RG_PATH')
  })

  it('streams files-with-matches output and caps at maxFiles', async () => {
    const searchPromise = findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
      maxFiles: 3,
    })

    await waitForSpawn()
    mockProcess.stdout.emit(
      'data',
      Buffer.from('src/a.ts\nsrc/b.ts\nsrc/c.ts\nsrc/d.ts\n'),
    )

    const value = getValue(await searchPromise)
    expect(value.truncated).toBe(true)
    expect(value.count).toBe(3)
    expect(value.files).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts'])
  })

  it('caps an unterminated stdout line without retaining it', async () => {
    const searchPromise = findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
    })

    await waitForSpawn()
    mockProcess.stdout.emit('data', Buffer.from('x'.repeat(1024 * 1024 + 1)))

    const value = getValue(await searchPromise)
    expect(value.truncated).toBe(true)
    expect(value.count).toBe(0)
    expect(value.files).toEqual([])
  })

  it('short-circuits when called with an already-aborted signal', async () => {
    const controller = new AbortController()
    controller.abort(new Error('caller cancelled'))

    const result = await findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
      signal: controller.signal,
    })

    const value = result[0].value as { errorMessage: string }
    expect(value.errorMessage).toBe('caller cancelled')
    expect(mockSpawn).not.toHaveBeenCalled()
  })

  it('kills the ripgrep child when the signal aborts mid-flight', async () => {
    const controller = new AbortController()
    const searchPromise = findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
      signal: controller.signal,
    })

    await waitForSpawn()
    expect(mockSpawn).toHaveBeenCalledTimes(1)
    controller.abort(new Error('stop search'))

    const result = await searchPromise
    const value = result[0].value as { errorMessage: string }
    expect(value.errorMessage).toBe('stop search')
    expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it('optionally groups matches by containing symbols', async () => {
    fs.mkdirSync(path.join(projectPath, 'src'), { recursive: true })
    fs.writeFileSync(
      path.join(projectPath, 'src/example.ts'),
      [
        'export function first() {',
        '  const value = "needle"',
        '  return value',
        '}',
        '',
        'class Second {',
        '  method() {',
        '    return "needle"',
        '  }',
        '}',
      ].join('\n'),
    )

    const searchPromise = findFilesMatchingContent({
      projectPath,
      pattern: 'needle',
      groupBySymbol: true,
    })

    const output = [
      createRgJsonMatch('src/example.ts', 2, '  const value = "needle"'),
      createRgJsonMatch('src/example.ts', 8, '    return "needle"'),
    ].join('\n')
    await waitForSpawn()
    mockProcess.stdout.emit('data', Buffer.from(output))
    mockProcess.emit('close', 0)

    const value = getValue(await searchPromise)
    expect(value.files).toEqual(['src/example.ts'])
    expect(value.groups).toEqual([
      {
        file: 'src/example.ts',
        matchCount: 2,
        symbols: ['first', 'method'],
      },
    ])

    const args = mockSpawn.mock.calls[0][1] as string[]
    expect(args).toContain('--json')
    expect(args).not.toContain('-l')
  })

  it('parseSafeRipgrepFlags accepts attached numeric context flags and gives actionable missing-value guidance', async () => {
    const { parseSafeRipgrepFlags } = await import(
      '../tools/find-files-matching-content'
    )
    const attached = parseSafeRipgrepFlags(['-A3', '-B2', '-C5'], {
      toolName: 'code_search',
      extraSwitchesWithValue: ['-A', '-B', '-C'],
    })
    expect(attached).toEqual({ flags: ['-A', '3', '-B', '2', '-C', '5'] })

    const missing = parseSafeRipgrepFlags('-C', {
      toolName: 'code_search',
      extraSwitchesWithValue: ['-A', '-B', '-C'],
    })
    expect('errorMessage' in missing).toBe(true)
    if ('errorMessage' in missing) {
      expect(missing.errorMessage).toContain("Invalid ripgrep flag '-C': missing value.")
      expect(missing.errorMessage).toContain("'-C 3'")
    }
  })
})
