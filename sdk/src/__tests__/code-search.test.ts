import {
  asCodeSearchResult,
  createRgJsonMatch,
  createRgJsonContext,
} from '@codebuff/common/testing/mocks'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, expect, it, mock, beforeEach, afterEach } from 'bun:test'

import { getBundledRgPath } from '../native/ripgrep'
import { codeSearch as executeSearch } from '../tools/code-search'

import {
  createSearchExecutionFixture,
  createSearchMockChild,
  searchMockChildClosed,
  waitForSearchSpawn,
} from './fixtures/search-execution'

import type { MockChildProcess } from '@codebuff/common/testing/mocks'

describe('codeSearch', () => {
  let mockSpawn: ReturnType<typeof mock>
  let mockProcess: MockChildProcess
  let fixture: Awaited<ReturnType<typeof createSearchExecutionFixture>>
  let expectedSpawnCount = 0
  const codeSearch = (input: Parameters<typeof executeSearch>[0]) => {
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

  beforeEach(async () => {
    mockProcess = createSearchMockChild()
    mockSpawn = mock(() => mockProcess)
    fixture = await createSearchExecutionFixture({
      projectPath: '/test/project',
      spawn: (command, argv, options) => mockSpawn(command, argv, options),
    })
  })

  afterEach(async () => {
    await fixture.close()
    mock.restore()
  })

  describe('ripgrep path resolution', () => {
    it('does not return a stale CODEBUFF_RG_PATH override', () => {
      const stalePath = '/definitely/missing/codebuff/rg'

      try {
        expect(
          getBundledRgPath(undefined, {
            CODEBUFF_RG_PATH: stalePath,
            PATH: '',
          }),
        ).not.toBe(stalePath)
      } catch (error) {
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toContain('Ripgrep binary not found')
      }
    })

    it('does not accept a directory as CODEBUFF_RG_PATH', () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-dir-'))
      try {
        expect(
          getBundledRgPath(undefined, {
            CODEBUFF_RG_PATH: directory,
            PATH: '',
          }),
        ).not.toBe(directory)
      } catch (error) {
        expect((error as Error).message).toContain('Ripgrep binary not found')
      } finally {
        fs.rmSync(directory, { recursive: true, force: true })
      }
    })

    it('does not accept a non-executable file as CODEBUFF_RG_PATH', () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-file-'))
      const candidate = path.join(directory, 'rg')
      fs.writeFileSync(candidate, '#!/bin/sh\nexit 0\n', { mode: 0o600 })
      try {
        expect(
          getBundledRgPath(undefined, {
            CODEBUFF_RG_PATH: candidate,
            PATH: '',
          }),
        ).not.toBe(candidate)
      } catch (error) {
        expect((error as Error).message).toContain('Ripgrep binary not found')
      } finally {
        fs.rmSync(directory, { recursive: true, force: true })
      }
    })
  })

  describe('basic search', () => {
    it('reports an actual signal from the child close event', async () => {
      const search = codeSearch({
        projectPath: '/test/project',
        pattern: 'needle',
        flags: '-l',
      })
      await waitForSpawn()
      mockProcess.emit('close', null, 'SIGTERM')
      const result = asCodeSearchResult((await search)[0])
      expect(result.errorMessage).toContain(
        'ripgrep terminated by signal SIGTERM',
      )
    })

    it('lists matching files when requested and preserves ripgrep diagnostics', async () => {
      const search = codeSearch({
        projectPath: '/test/project',
        pattern: '[',
        flags: '-l',
      })
      await waitForSpawn()
      const args = mockSpawn.mock.calls[0]![1] as string[]
      expect(args).toContain('-l')
      expect(args).not.toContain('--json')
      mockProcess.stderr.emit('data', Buffer.from('regex parse error'))
      mockProcess.emit('close', 2)
      const result = asCodeSearchResult((await search)[0])
      expect(result.stderr).toContain('regex parse error')
      expect('exitCode' in result && result.exitCode).toBe(2)
    })

    it('returns matching file paths in files-only mode', async () => {
      const search = codeSearch({
        projectPath: '/test/project',
        pattern: 'needle',
        flags: '--files-with-matches',
      })
      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from('src/a.ts\nsrc/b.ts\n'))
      mockProcess.emit('close', 0)
      const result = asCodeSearchResult((await search)[0])
      expect(result.stdout).toBe('src/a.ts\nsrc/b.ts')
      expect('exitCode' in result && result.exitCode).toBe(0)
    })

    it('should parse standard ripgrep output without context flags', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'import',
      })

      // Simulate ripgrep JSON output
      const output = [
        createRgJsonMatch('file1.ts', 1, 'import foo from "bar"'),
        createRgJsonMatch('file1.ts', 5, 'import { baz } from "qux"'),
        createRgJsonMatch('file2.ts', 10, 'import React from "react"'),
      ].join('\n')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      expect(result[0].type).toBe('json')
      const value = asCodeSearchResult(result[0])
      expect(value.stdout).toContain('Found 3 matches')
      expect(value.stdout).toContain('file1.ts:')
      expect(value.stdout).toContain('  Line 1: import foo from "bar"')
      expect(value.stdout).toContain('file2.ts:')
    })

    it('filters mandatory-sensitive file matches from exact search output', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'token',
      })
      await waitForSpawn()
      mockProcess.stdout.emit(
        'data',
        Buffer.from(
          [
            createRgJsonMatch('.env', 1, 'TOKEN=super-secret'),
            createRgJsonMatch(
              'src/config.ts',
              2,
              'export const token = "safe"',
            ),
          ].join('\n'),
        ),
      )
      mockProcess.emit('close', 0)

      const value = asCodeSearchResult((await searchPromise)[0])
      expect(value.stdout).not.toContain('super-secret')
      expect(value.stdout).not.toContain('.env:')
      expect(value.stdout).toContain('src/config.ts:')
    })

    it('applies the host file filter to search results', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'token',
        fileFilter: (filePath) => ({
          status: filePath === 'blocked.ts' ? 'blocked' : 'allow',
        }),
      })
      await waitForSpawn()
      mockProcess.stdout.emit(
        'data',
        Buffer.from(
          [
            createRgJsonMatch('blocked.ts', 1, 'secret token'),
            createRgJsonMatch('allowed.ts', 1, 'public token'),
          ].join('\n'),
        ),
      )
      mockProcess.emit('close', 0)

      const value = asCodeSearchResult((await searchPromise)[0])
      expect(value.stdout).not.toContain('blocked.ts')
      expect(value.stdout).toContain('allowed.ts')
    })

    it('filters sensitive and host-blocked paths from close-handler remainder flush', async () => {
      // Final JSON chunk often lacks a trailing newline, so the close handler
      // must apply the same isReadPathBlocked/fileFilter gate as streaming.
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'token',
        fileFilter: (filePath) => ({
          status: filePath === 'blocked.ts' ? 'blocked' : 'allow',
        }),
      })

      const remainderWithoutTrailingNewline = [
        createRgJsonMatch('.env', 1, 'TOKEN=super-secret'),
        createRgJsonContext('.env', 2, 'NEXT=still-secret'),
        createRgJsonMatch('blocked.ts', 1, 'secret token'),
        createRgJsonContext('blocked.ts', 2, 'more secret'),
        createRgJsonMatch('allowed.ts', 1, 'public token'),
        createRgJsonContext('allowed.ts', 2, 'public context'),
      ].join('\n')

      await waitForSpawn()
      mockProcess.stdout.emit(
        'data',
        Buffer.from(remainderWithoutTrailingNewline),
      )
      mockProcess.emit('close', 0)

      const value = asCodeSearchResult((await searchPromise)[0])
      expect(value.stdout).not.toContain('super-secret')
      expect(value.stdout).not.toContain('still-secret')
      expect(value.stdout).not.toContain('.env:')
      expect(value.stdout).not.toContain('blocked.ts')
      expect(value.stdout).not.toContain('secret token')
      expect(value.stdout).toContain('allowed.ts')
      expect(value.stdout).toContain('public token')
      expect(value.stdout).toContain('public context')
    })
  })

  describe('context flags handling', () => {
    it('should correctly parse output with -A flag (after context)', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'import.*env',
        flags: '-A 2',
      })

      // Ripgrep JSON output with -A 2 includes match + 2 context lines after
      const output = [
        createRgJsonMatch('test.ts', 1, 'import { env } from "./config"'),
        createRgJsonContext('test.ts', 2, 'const apiUrl = env.API_URL'),
        createRgJsonContext('test.ts', 3, 'const apiKey = env.API_KEY'),
        createRgJsonMatch('other.ts', 5, 'import env from "process"'),
        createRgJsonContext('other.ts', 6, 'const nodeEnv = env.NODE_ENV'),
        createRgJsonContext('other.ts', 7, 'const port = env.PORT'),
      ].join('\n')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      expect(result[0].type).toBe('json')
      const value = asCodeSearchResult(result[0])

      expect(value.stdout).toContain('Found 2 matches')

      // Should contain match lines
      expect(value.stdout).toContain('import { env } from "./config"')
      expect(value.stdout).toContain('import env from "process"')

      // Should contain context lines (this is the bug - they're currently missing)
      expect(value.stdout).toContain('const apiUrl = env.API_URL')
      expect(value.stdout).toContain('const apiKey = env.API_KEY')
      expect(value.stdout).toContain('const nodeEnv = env.NODE_ENV')
      expect(value.stdout).toContain('const port = env.PORT')
    })

    it('should correctly parse output with -B flag (before context)', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'export',
        flags: '-B 2',
      })

      // Ripgrep JSON output with -B 2 includes 2 context lines before + match
      const output = [
        createRgJsonContext('app.ts', 1, 'import React from "react"'),
        createRgJsonContext('app.ts', 2, ''),
        createRgJsonMatch('app.ts', 3, 'export const main = () => {}'),
        createRgJsonContext(
          'utils.ts',
          8,
          'function validateInput(x: string) {',
        ),
        createRgJsonContext('utils.ts', 9, '  return x.length > 0'),
        createRgJsonMatch('utils.ts', 10, 'export function helper() {}'),
      ].join('\n')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      // Should contain match lines
      expect(value.stdout).toContain('export const main = () => {}')
      expect(value.stdout).toContain('export function helper() {}')

      // Should contain before context lines
      expect(value.stdout).toContain('import React from "react"')
      expect(value.stdout).toContain('function validateInput(x: string) {')
      expect(value.stdout).toContain('return x.length > 0')
    })

    it('should correctly parse output with -C flag (context before and after)', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'TODO',
        flags: '-C 1',
      })

      // Ripgrep JSON output with -C 1 includes 1 line before + match + 1 line after
      const output = [
        createRgJsonContext('code.ts', 5, 'function processData() {'),
        createRgJsonMatch('code.ts', 6, '  // TODO: implement this'),
        createRgJsonContext('code.ts', 7, '  return null'),
      ].join('\n')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      // Should contain match line
      expect(value.stdout).toContain('TODO: implement this')

      // Should contain context lines before and after
      expect(value.stdout).toContain('function processData() {')
      expect(value.stdout).toContain('return null')
    })

    it('should handle -A flag with multiple matches in same file', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'import',
        flags: '-A 1',
      })

      const output = [
        createRgJsonMatch('file.ts', 1, 'import foo from "foo"'),
        createRgJsonContext('file.ts', 2, 'import bar from "bar"'),
        createRgJsonMatch('file.ts', 3, 'import baz from "baz"'),
        createRgJsonContext('file.ts', 4, ''),
      ].join('\n')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      // Should contain all matches
      expect(value.stdout).toContain('import foo from "foo"')
      expect(value.stdout).toContain('import baz from "baz"')

      // Context line appears as both context and match
      expect(value.stdout).toContain('import bar from "bar"')
    })

    it('should handle -B flag at start of file', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'import',
        flags: '-B 2',
      })

      // First line match has no before context
      const output = createRgJsonMatch('file.ts', 1, 'import foo from "foo"')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      // Should still work with match at file start
      expect(value.stdout).toContain('import foo from "foo"')
    })

    it('should skip separator lines between result groups', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'test',
        flags: '-A 1',
      })

      const output = [
        createRgJsonMatch('file1.ts', 1, 'test line'),
        createRgJsonMatch('file2.ts', 5, 'another test'),
      ].join('\n')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      // Should not contain '--' separator
      expect(value.stdout).not.toContain('--')
    })
  })

  describe('edge cases with context lines', () => {
    it('should handle filenames with hyphens correctly', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'import',
        flags: '-A 1',
      })

      const output = [
        createRgJsonMatch('my-file.ts', 1, 'import foo'),
        createRgJsonMatch('other-file.ts', 5, 'import bar'),
      ].join('\n')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      // Files are formatted with filename on its own line followed by content
      expect(value.stdout).toContain('my-file.ts:')
      expect(value.stdout).toContain('import foo')
      expect(value.stdout).toContain('other-file.ts:')
      expect(value.stdout).toContain('import bar')
    })

    it('should handle filenames with multiple hyphens and underscores', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'test',
        flags: '-A 1',
      })

      const output = createRgJsonMatch(
        'my-complex_file-name.ts',
        10,
        'test content',
      )

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      // Should parse correctly despite multiple hyphens in filename
      expect(value.stdout).toContain('my-complex_file-name.ts:')
      expect(value.stdout).toContain('test content')
    })

    it('should not accumulate entire file content (regression test)', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'import.*env',
        flags: '-A 2',
        maxOutputStringLength: 20000,
      })

      const output = [
        createRgJsonMatch('large-file.ts', 5, 'import { env } from "config"'),
        createRgJsonMatch('other.ts', 1, 'import env'),
      ].join('\n')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      // Output should be reasonably sized, not including entire file
      expect(value.stdout!.length).toBeLessThan(2000)

      // Should still contain the matches
      expect(value.stdout).toContain('large-file.ts:')
      expect(value.stdout).toContain('other.ts:')
    })
  })

  describe('result limiting with context lines', () => {
    it('should respect maxResults per file with context lines', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'test',
        flags: '-A 1',
        maxResults: 2,
      })

      const output = [
        createRgJsonMatch('file.ts', 1, 'test 1'),
        createRgJsonContext('file.ts', 2, 'context 1'),
        createRgJsonMatch('file.ts', 5, 'test 2'),
        createRgJsonContext('file.ts', 6, 'context 2'),
        createRgJsonMatch('file.ts', 10, 'test 3'),
        createRgJsonContext('file.ts', 11, 'context 3'),
        createRgJsonMatch('file.ts', 15, 'test 4'),
        createRgJsonContext('file.ts', 16, 'context 4'),
      ].join('\n')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      // Should be limited to 2 match results per file (context lines don't count toward limit)
      // Count how many 'test' matches are in the output
      const testMatches = (value.stdout!.match(/test \d/g) || []).length
      expect(testMatches).toBeLessThanOrEqual(2)
      expect(value.stdout).toContain('Results limited')

      // Should still include context lines for the matches that are shown
      if (value.stdout!.includes('test 1')) {
        expect(value.stdout).toContain('context 1')
      }
      if (value.stdout!.includes('test 2')) {
        expect(value.stdout).toContain('context 2')
      }
    })

    it('should not report truncation when matches exactly equal maxResults', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'test',
        maxResults: 2,
      })

      const output = [
        createRgJsonMatch('file.ts', 1, 'test 1'),
        createRgJsonMatch('file.ts', 2, 'test 2'),
      ].join('\n')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      expect(value.stdout).toContain('Found 2 matches')
      expect(value.stdout).not.toContain('Results limited')
    })

    it('should respect globalMaxResults with context lines', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'test',
        flags: '-A 1',
        globalMaxResults: 3,
      })

      const output = [
        createRgJsonMatch('file1.ts', 1, 'test 1'),
        createRgJsonContext('file1.ts', 2, 'context 1'),
        createRgJsonMatch('file1.ts', 5, 'test 2'),
        createRgJsonContext('file1.ts', 6, 'context 2'),
        createRgJsonMatch('file2.ts', 1, 'test 3'),
        createRgJsonContext('file2.ts', 2, 'context 3'),
        createRgJsonMatch('file2.ts', 5, 'test 4'),
        createRgJsonContext('file2.ts', 6, 'context 4'),
      ].join('\n')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      // Should be limited globally to 3 match results (context lines don't count)
      const matches = (value.stdout!.match(/test \d/g) || []).length
      expect(matches).toBeLessThanOrEqual(3)
      // Check for either 'Global limit' message or truncation indicator
      const hasLimitMessage =
        value.stdout!.includes('Global limit') ||
        value.stdout!.includes('Results limited')
      expect(hasLimitMessage).toBe(true)
    })

    it('should not count context lines toward maxResults limit', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'match',
        flags: '-A 2 -B 2',
        maxResults: 1,
      })

      const output = [
        createRgJsonContext('file.ts', 1, 'context before 1'),
        createRgJsonContext('file.ts', 2, 'context before 2'),
        createRgJsonMatch('file.ts', 3, 'match line'),
        createRgJsonContext('file.ts', 4, 'context after 1'),
        createRgJsonContext('file.ts', 5, 'context after 2'),
      ].join('\n')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      // Should include the match
      expect(value.stdout).toContain('match line')

      // Should include all context lines even though maxResults is 1
      expect(value.stdout).toContain('context before 1')
      expect(value.stdout).toContain('context before 2')
      expect(value.stdout).toContain('context after 1')
      expect(value.stdout).toContain('context after 2')
    })
  })

  describe('malformed output handling', () => {
    it('should skip lines without separator', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'test',
      })

      const output = [
        createRgJsonMatch('file.ts', 1, 'valid line'),
        'malformed line without proper JSON',
        createRgJsonMatch('file.ts', 2, 'another valid line'),
      ].join('\n')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      // Should still process valid lines
      expect(value.stdout).toContain('valid line')
      expect(value.stdout).toContain('another valid line')
    })

    it('should handle empty output', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'nonexistent',
      })

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(''))
      mockProcess.emit('close', 1)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      expect(value.stdout).toBe('Found 0 matches')
    })
  })

  describe('bug fixes validation', () => {
    it('should handle patterns starting with hyphen (regression test)', async () => {
      // Bug: Patterns starting with '-' were misparsed as flags
      // Fix: Added '--' separator before pattern in args
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: '-foo',
      })

      const output = createRgJsonMatch('file.ts', 1, 'const x = -foo')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      expect(value.stdout).toContain('file.ts:')
      expect(value.stdout).toContain('-foo')
    })

    it('should strip trailing newlines from line text (regression test)', async () => {
      // Bug: JSON lineText includes trailing \n, causing blank lines
      // Fix: Strip \r?\n from lineText
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'import',
      })

      // Simulate ripgrep JSON with trailing newlines in lineText
      const output = JSON.stringify({
        type: 'match',
        data: {
          path: { text: 'file.ts' },
          lines: { text: 'import foo from "bar"\n' }, // trailing newline
          line_number: 1,
        },
      })

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      // Should not have double newlines or blank lines
      expect(value.stdout).not.toContain('\n\n\n')
      expect(value.stdout).toContain('import foo')
    })

    it('should process multiple JSON objects in remainder at close (regression test)', async () => {
      // Bug: Only processed one JSON object in remainder
      // Fix: Loop through all complete lines in remainder
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'test',
      })

      // Send partial JSON chunks that will be completed in remainder
      const match1 = createRgJsonMatch('file1.ts', 1, 'test 1')
      const match2 = createRgJsonMatch('file2.ts', 2, 'test 2')
      const match3 = createRgJsonMatch('file3.ts', 3, 'test 3')

      // Send as one chunk without trailing newline to simulate remainder scenario
      const output = `${match1}\n${match2}\n${match3}`

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      // All three matches should be processed
      expect(value.stdout).toContain('file1.ts:')
      expect(value.stdout).toContain('file2.ts:')
      expect(value.stdout).toContain('file3.ts:')
    })

    it('rejects output-shape flags like -v/-c for code_search', async () => {
      for (const flags of ['-v', '-c', '--count-matches']) {
        mockProcess = createSearchMockChild()
        mockSpawn = mock(() => mockProcess)

        const result = await codeSearch({
          projectPath: '/test/project',
          pattern: 'token',
          flags,
        })
        const value = result[0].value as { errorMessage?: string }
        expect(value.errorMessage).toContain('Unsupported ripgrep flag')
        expect(value.errorMessage).toContain(flags)
        expect(mockSpawn).not.toHaveBeenCalled()
      }
    })

    it('should enforce output size limit during streaming (regression test)', async () => {
      // Bug: Output size only checked at end, could exceed limit
      // Fix: Check estimatedOutputLen during streaming and stop early
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'test',
        maxOutputStringLength: 200, // Very small limit
        globalMaxResults: 1000, // Set high so output size limit is hit first
        maxResults: 1000, // Set high so per-file limit doesn't interfere
      })

      // Generate matches with long content to quickly exceed output size
      const matches: string[] = []
      for (let i = 0; i < 20; i++) {
        matches.push(
          createRgJsonMatch(
            'file.ts',
            i,
            `test line ${i} with some content that is quite long to fill up the buffer quickly`,
          ),
        )
      }
      const output = matches.join('\n')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      // Should have limited output - either by early stop or final truncation
      // The output should be truncated and not contain all 20 matches
      const matchCount = (value.stdout!.match(/test line \d+/g) || []).length
      expect(matchCount).toBeLessThan(20)
      // Should indicate truncation happened
      const hasTruncationMessage =
        value.stdout!.includes('truncated') ||
        value.stdout!.includes('limit reached') ||
        value.stdout!.includes('Output size limit')
      expect(hasTruncationMessage).toBe(true)
    })

    it('should handle non-UTF8 paths using path.bytes (regression test)', async () => {
      // Bug: Only handled path.text, not path.bytes for non-UTF8 paths
      // Fix: Check both path.text and path.bytes
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'test',
      })

      // Simulate ripgrep JSON with path.bytes instead of path.text
      const output = JSON.stringify({
        type: 'match',
        data: {
          path: { bytes: 'file-with-bytes.ts' }, // Using bytes field
          lines: { text: 'test content' },
          line_number: 1,
        },
      })

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      // Should handle path.bytes
      expect(value.stdout).toContain('file-with-bytes.ts:')
      expect(value.stdout).toContain('test content')
    })
  })

  describe('glob pattern handling', () => {
    it('supports an exact TSX type without changing the semantics of other type filters', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project', pattern: 'import', flags: ['--type=tsx', '-t', 'js'],
      })
      await waitForSpawn()
      mockProcess.emit('close', 1)
      const result = asCodeSearchResult((await searchPromise)[0])
      expect(result.errorMessage).toBeUndefined()
      const args = mockSpawn.mock.calls.at(-1)![1] as string[]
      expect(args.slice(0, args.indexOf('--')).join(' ')).toContain('--type-add tsx:*.tsx')
      expect(args.slice(0, args.indexOf('--')).join(' ')).toContain('--type tsx -t js')
    })
    it('should handle -g flag with glob patterns like *.ts', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'import',
        flags: '-g *.ts',
      })

      const output = [
        createRgJsonMatch('file.ts', 1, 'import foo from "bar"'),
        createRgJsonMatch('file.ts', 5, 'import { baz } from "qux"'),
      ].join('\n')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      expect(result[0].type).toBe('json')
      const value = asCodeSearchResult(result[0])
      expect(value.stdout).toContain('file.ts:')

      // Verify the args passed to spawn include the glob flag correctly
      expect(mockSpawn).toHaveBeenCalled()
      const spawnArgs = mockSpawn.mock.calls[0]![1] as string[]
      expect(spawnArgs).toContain('-g')
      expect(spawnArgs).toContain('*.ts')
    })

    it('should handle -g flag with multiple glob patterns', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'import',
        flags: '-g *.ts -g *.tsx',
      })

      const output = createRgJsonMatch(
        'file.tsx',
        1,
        'import React from "react"',
      )

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      expect(result[0].type).toBe('json')
      const value = asCodeSearchResult(result[0])
      expect(value.stdout).toContain('file.tsx:')

      // Verify both user-provided glob patterns are passed correctly.
      // codeSearch also injects default excluded globs via -g flags.
      const spawnArgs = mockSpawn.mock.calls[0]![1] as string[]
      const userGlobPairs = spawnArgs
        .map((arg, i) => (arg === '-g' ? spawnArgs[i + 1] : undefined))
        .filter((arg): arg is string => arg === '*.ts' || arg === '*.tsx')
      expect(userGlobPairs).toEqual(['*.ts', '*.tsx'])
    })

    it('accepts structured flags and repairs a quoted combined expression', async () => {
      for (const flags of [
        ['-t', 'ts', '-g', 'src/**'],
        "'-t ts -g src/**'",
        '"-t ts -g src/**"',
      ]) {
        const searchPromise = codeSearch({
          projectPath: '/test/project',
          pattern: 'import',
          flags,
        })
        await waitForSpawn()
        mockProcess.stdout.emit(
          'data',
          Buffer.from(createRgJsonMatch('src/file.ts', 1, 'import x')),
        )
        mockProcess.emit('close', 0)
        await searchPromise

        const spawnArgs = mockSpawn.mock.calls.at(-1)![1] as string[]
        expect(spawnArgs).toEqual(
          expect.arrayContaining(['-t', 'ts', '-g', 'src/**']),
        )
      }
    })

    it('ignores redundant line-number flags while preserving safe flags', async () => {
      for (const flags of ['-n -i', ['--line-number', '-g', '*.ts']]) {
        const searchPromise = codeSearch({
          projectPath: '/test/project',
          pattern: 'import',
          flags,
        })
        await waitForSpawn()
        mockProcess.stdout.emit(
          'data',
          Buffer.from(createRgJsonMatch('file.ts', 1, 'import x')),
        )
        mockProcess.emit('close', 0)
        await searchPromise

        const spawnArgs = mockSpawn.mock.calls.at(-1)![1] as string[]
        expect(spawnArgs.filter((arg) => arg === '-n')).toHaveLength(1)
        expect(spawnArgs).not.toContain('--line-number')
        if (Array.isArray(flags)) {
          expect(spawnArgs).toEqual(expect.arrayContaining(['-g', '*.ts']))
        } else {
          expect(spawnArgs).toContain('-i')
        }
      }
    })

    it('should strip single quotes from glob pattern arguments (regression: spawn has no shell)', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'auth',
        flags: "-g 'authentication.knowledge.md'",
      })

      const output = createRgJsonMatch(
        'authentication.knowledge.md',
        5,
        'auth content',
      )

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])
      expect(value.stdout).toContain('authentication.knowledge.md:')

      // Verify the quotes were stripped before passing to spawn
      const spawnArgs = mockSpawn.mock.calls[0]![1] as string[]
      expect(spawnArgs).toContain('authentication.knowledge.md')
      expect(spawnArgs).not.toContain("'authentication.knowledge.md'")
    })

    it('should strip double quotes from glob pattern arguments', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'import',
        flags: '-g "*.ts"',
      })

      const output = createRgJsonMatch('file.ts', 1, 'import foo')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])
      expect(value.stdout).toContain('file.ts:')

      const spawnArgs = mockSpawn.mock.calls[0]![1] as string[]
      expect(spawnArgs).toContain('*.ts')
      expect(spawnArgs).not.toContain('"*.ts"')
    })

    it('should strip quotes from multiple glob patterns', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'import',
        flags: "-g '*.ts' -g '*.tsx'",
      })

      const output = createRgJsonMatch('file.tsx', 1, 'import React')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      await searchPromise

      const spawnArgs = mockSpawn.mock.calls[0]![1] as string[]
      expect(spawnArgs).toContain('*.ts')
      expect(spawnArgs).toContain('*.tsx')
      expect(spawnArgs).not.toContain("'*.ts'")
      expect(spawnArgs).not.toContain("'*.tsx'")
    })

    it('should not deduplicate flag-argument pairs', async () => {
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'import',
        flags: '-g *.ts -i -g *.tsx',
      })

      const output = createRgJsonMatch(
        'file.tsx',
        1,
        'import React from "react"',
      )

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise

      // Verify flags are preserved in order without deduplication
      const spawnArgs = mockSpawn.mock.calls[0]![1] as string[]
      const flagsSection = spawnArgs.slice(0, spawnArgs.indexOf('--'))
      expect(flagsSection).toContain('-g')
      expect(flagsSection).toContain('*.ts')
      expect(flagsSection).toContain('-i')
      expect(flagsSection).toContain('*.tsx')

      // User-provided -g flags should be preserved in order; codeSearch also
      // injects default excluded globs via -g flags.
      const userGlobPairs = flagsSection
        .map((arg, i) => (arg === '-g' ? flagsSection[i + 1] : undefined))
        .filter((arg): arg is string => arg === '*.ts' || arg === '*.tsx')
      expect(userGlobPairs).toEqual(['*.ts', '*.tsx'])
    })
  })

  describe('timeout handling', () => {
    it('should timeout after specified seconds', async () => {
      // Create a mock process that doesn't auto-emit close when killed
      // to properly test the timeout path
      const slowMockProcess = createSearchMockChild()
      // Override kill to not emit close (simulating a hung process)
      slowMockProcess.kill = mock(() => {
        slowMockProcess.killed = true
        return true
      })

      mockSpawn = mock(() => slowMockProcess)

      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'test',
        timeoutSeconds: 1,
      })

      // Don't emit any data - just wait for the timeout to trigger
      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      // Should have timed out with an error message
      expect(value.errorMessage).toBeDefined()
      expect(value.errorMessage).toContain('timed out')
    })
  })

  describe('cwd parameter handling', () => {
    it('should handle cwd: "." correctly', async () => {
      const projectPath = fs.mkdtempSync(
        path.join(os.tmpdir(), 'code-search-cwd-'),
      )
      const searchPromise = codeSearch({
        projectPath,
        pattern: 'test',
        cwd: '.',
      })

      const output = createRgJsonMatch('file.ts', 1, 'test content')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const _result = await searchPromise
      const value = asCodeSearchResult(_result[0])

      // Should work correctly and not have an error
      expect(value.errorMessage).toBeUndefined()
      expect(value.stdout).toContain('file.ts:')
      expect(value.stdout).toContain('test content')

      // Verify spawn was called with correct cwd
      expect(mockSpawn).toHaveBeenCalled()
      const spawnOptions = mockSpawn.mock.calls[0]![2] as { cwd: string }
      // When cwd is '.', it should resolve to the project root
      expect(spawnOptions.cwd).toBe(projectPath)
      fs.rmSync(projectPath, { recursive: true, force: true })
    })

    it('should handle cwd: "subdir" correctly', async () => {
      const projectPath = fs.mkdtempSync(
        path.join(os.tmpdir(), 'code-search-cwd-'),
      )
      fs.mkdirSync(path.join(projectPath, 'subdir'))
      const searchPromise = codeSearch({
        projectPath,
        pattern: 'test',
        cwd: 'subdir',
      })

      const output = createRgJsonMatch('file.ts', 1, 'test content')

      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])

      expect(value.errorMessage).toBeUndefined()
      expect(value.stdout).toContain('file.ts:')

      // Verify spawn was called with correct cwd
      expect(mockSpawn).toHaveBeenCalled()
      const spawnOptions = mockSpawn.mock.calls[0]![2] as { cwd: string }
      expect(spawnOptions.cwd).toBe(path.join(projectPath, 'subdir'))
      fs.rmSync(projectPath, { recursive: true, force: true })
    })

    it('allows cwd outside the project directory', async () => {
      const projectPath = fs.mkdtempSync(
        path.join(os.tmpdir(), 'code-search-cwd-'),
      )
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'))
      try {
        const searchPromise = codeSearch({
          projectPath,
          pattern: 'test',
          cwd: outsideDir,
        })

        const output = createRgJsonMatch('file.ts', 1, 'test content')
        await waitForSpawn()
        mockProcess.stdout.emit('data', Buffer.from(output))
        mockProcess.emit('close', 0)

        const result = await searchPromise
        const value = asCodeSearchResult(result[0])

        expect(value.errorMessage).toBeUndefined()
        expect(mockSpawn).toHaveBeenCalled()
        const spawnOptions = mockSpawn.mock.calls[0]![2] as { cwd: string }
        expect(spawnOptions.cwd).toBe(fs.realpathSync.native(outsideDir))
      } finally {
        fs.rmSync(projectPath, { recursive: true, force: true })
        fs.rmSync(outsideDir, { recursive: true, force: true })
      }
    })
  })

  describe('cwd symlink resolution', () => {
    let tmpDir: string
    let outsideDir: string

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-search-'))
      outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'))
      // In-project symlink that escapes: tmpDir/evil -> outsideDir
      fs.symlinkSync(outsideDir, path.join(tmpDir, 'evil'))
      // Legit in-project symlink: tmpDir/link -> tmpDir/real
      fs.mkdirSync(path.join(tmpDir, 'real'))
      fs.symlinkSync(path.join(tmpDir, 'real'), path.join(tmpDir, 'link'))
    })

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true })
      fs.rmSync(outsideDir, { recursive: true, force: true })
    })

    it('follows a cwd symlink that points outside the project', async () => {
      const searchPromise = codeSearch({
        projectPath: tmpDir,
        pattern: 'test',
        cwd: 'evil',
      })
      const output = createRgJsonMatch('file.ts', 1, 'test content')
      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])
      expect(value.errorMessage).toBeUndefined()
      expect(mockSpawn).toHaveBeenCalled()
      const spawnOptions = mockSpawn.mock.calls[0]![2] as { cwd: string }
      expect(spawnOptions.cwd).toBe(fs.realpathSync.native(outsideDir))
    })

    it('coerces a file passed as cwd into a single-file search path', async () => {
      const filePath = path.join(tmpDir, 'package.json')
      fs.writeFileSync(filePath, '{}')

      const searchPromise = codeSearch({
        projectPath: tmpDir,
        pattern: 'test',
        cwd: 'package.json',
      })

      const output = createRgJsonMatch('package.json', 1, 'test content')
      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])
      expect(value.errorMessage).toBeUndefined()
      expect(mockSpawn).toHaveBeenCalled()
      const spawnArgs = mockSpawn.mock.calls[0]![1] as string[]
      const spawnOptions = mockSpawn.mock.calls[0]![2] as { cwd: string }
      // Process cwd is project root; search path is the file (not '.' + hidden).
      expect(spawnOptions.cwd).toBe(fs.realpathSync.native(tmpDir))
      expect(spawnArgs).toContain('package.json')
      expect(spawnArgs.indexOf('package.json')).toBeGreaterThan(
        spawnArgs.indexOf('--'),
      )
      // Must not fall back to whole-tree search via '.'
      const pathArgs = spawnArgs.slice(spawnArgs.indexOf('--') + 2)
      expect(pathArgs).not.toContain('.')
      expect(pathArgs).toContain('package.json')
    })

    it('passes paths file targets to ripgrep instead of the whole tree', async () => {
      fs.mkdirSync(path.join(tmpDir, 'subdir'), { recursive: true })
      fs.writeFileSync(
        path.join(tmpDir, 'subdir', 'file.ts'),
        'export const x = 1',
      )

      const searchPromise = codeSearch({
        projectPath: tmpDir,
        pattern: 'export',
        paths: ['subdir/file.ts'],
      })

      const output = createRgJsonMatch(
        'subdir/file.ts',
        1,
        'export const x = 1',
      )
      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])
      expect(value.errorMessage).toBeUndefined()
      expect(mockSpawn).toHaveBeenCalled()
      const spawnArgs = mockSpawn.mock.calls[0]![1] as string[]
      const pathArgs = spawnArgs.slice(spawnArgs.indexOf('--') + 2)
      expect(
        pathArgs.some((p) => p.replace(/\\/g, '/').endsWith('subdir/file.ts')),
      ).toBe(true)
      expect(pathArgs).not.toContain('.')
    })

    it('accepts a directory in paths as a search root', async () => {
      fs.mkdirSync(path.join(tmpDir, 'subdir'), { recursive: true })
      fs.writeFileSync(path.join(tmpDir, 'subdir', 'file.ts'), 'const y = 2')

      const searchPromise = codeSearch({
        projectPath: tmpDir,
        pattern: 'const',
        paths: ['subdir'],
      })

      const output = createRgJsonMatch('subdir/file.ts', 1, 'const y = 2')
      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)

      const result = await searchPromise
      const value = asCodeSearchResult(result[0])
      expect(value.errorMessage).toBeUndefined()
      expect(mockSpawn).toHaveBeenCalled()
      const spawnArgs = mockSpawn.mock.calls[0]![1] as string[]
      const pathArgs = spawnArgs.slice(spawnArgs.indexOf('--') + 2)
      expect(
        pathArgs.some((p) => p.replace(/\\/g, '/').endsWith('subdir')),
      ).toBe(true)
      expect(pathArgs).not.toContain('.')
    })

    it('allows a cwd symlink that stays inside the project', async () => {
      const searchPromise = codeSearch({
        projectPath: tmpDir,
        pattern: 'test',
        cwd: 'link',
      })
      const output = createRgJsonMatch('file.ts', 1, 'test content')
      await waitForSpawn()
      mockProcess.stdout.emit('data', Buffer.from(output))
      mockProcess.emit('close', 0)
      const result = await searchPromise
      const value = asCodeSearchResult(result[0])
      expect(value.errorMessage).toBeUndefined()
      expect(value.stdout).toContain('test content')
      const spawnOptions = mockSpawn.mock.calls[0]![2] as { cwd: string }
      expect(spawnOptions.cwd).toBe(path.join(tmpDir, 'real'))
    })
  })

  describe('AbortSignal handling', () => {
    it('short-circuits when called with an already-aborted signal', async () => {
      const controller = new AbortController()
      controller.abort(new Error('caller cancelled'))
      const result = await codeSearch({
        projectPath: '/test/project',
        pattern: 'import',
        signal: controller.signal,
      })
      const value = asCodeSearchResult(result[0])
      expect(value.errorMessage).toBe('caller cancelled')
      // Should not have spawned a child at all.
      expect(mockSpawn).not.toHaveBeenCalled()
    })

    it('kills the ripgrep child when the signal aborts mid-flight', async () => {
      const controller = new AbortController()
      const searchPromise = codeSearch({
        projectPath: '/test/project',
        pattern: 'import',
        signal: controller.signal,
      })
      // Verify a child was spawned.
      await waitForSpawn()
      expect(mockSpawn).toHaveBeenCalledTimes(1)
      // Abort mid-flight. `controller.abort()` with no reason defaults to a
      // DOMException whose message is "The operation was aborted."; the
      // tool propagates that as the errorMessage verbatim.
      controller.abort()
      const result = await searchPromise
      const value = asCodeSearchResult(result[0])
      expect(value.errorMessage).toBe('The operation was aborted.')
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM')
    })
  })

  it('returns an error result when spawning ripgrep throws synchronously', async () => {
    mockSpawn.mockImplementation(() => {
      throw new Error('spawn ripgrep ENOENT')
    })

    const result = await codeSearch({
      projectPath: '/test/project',
      pattern: 'test',
    })

    const value = asCodeSearchResult(result[0])
    expect(value.errorMessage).toContain('spawn ripgrep ENOENT')
  })
})
