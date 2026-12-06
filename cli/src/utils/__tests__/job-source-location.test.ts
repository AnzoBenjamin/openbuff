import { expect, test } from 'bun:test'

import { parseJobSourceLocation } from '../job-source-location'

test('resolves one explicit diagnostic or stack frame to a worktree-relative source line', () => {
  for (const line of [
    '/work/tree/src/file.ts:23',
    'error\t/work/tree/src/file.ts:23:4: invalid value',
    '    at main (/work/tree/src/file.ts:23:4)',
    '[/work/tree/src/file.ts:23], error',
  ]) {
    expect(parseJobSourceLocation(line, '/work/tree', false)).toEqual({ path: 'src/file.ts', line: 23 })
  }
  expect(parseJobSourceLocation('error "/work/tree/with space/é.ts":2', '/work/tree/', false)).toEqual({
    path: 'with space/é.ts', line: 2,
  })
  expect(parseJobSourceLocation("at '/work/tree/with space/a.ts:4:3'", '/work/tree', false)).toEqual({
    path: 'with space/a.ts', line: 4,
  })
})

test('refuses ambiguous, incomplete, non-local, and non-canonical references', () => {
  for (const line of [
    'src/file.ts:4', './src/file.ts:4', 'file:///work/tree/src/file.ts:4', 'https://host/work/tree/src/file.ts:4',
    '/work/treehouse/src/file.ts:4', '/elsewhere/src/file.ts:4', 'C:/work/tree/src/file.ts:4',
    '/work/tree/../tree/src/file.ts:4', '/work/tree/./src/file.ts:4', '/work/tree//src/file.ts:4',
    '/work/tree/src/a.ts:1 /work/tree/src/b.ts:2', '/work/tree/src/a.ts:1 /elsewhere/b.ts:2',
    '/work/tree/src/a.ts:0', '/work/tree/src/a.ts:-1', '/work/tree/src/a.ts:1:0',
    '/work/tree/src/a.ts:1:2:3', '/work/tree/src/a.ts:9007199254740992',
    '/work/tree/src/a.ts:3\x00', '"prose with /work/tree/src/a.ts:3 in it"', '"/work/tree/src/a.ts:3',
    '/work/tree/src/a.ts:4\n/work/tree/src/b.ts:2', '/work/tree:4', '/work/tree/:4',
  ]) {
    expect(parseJobSourceLocation(line, '/work/tree', false), line).toBeUndefined()
  }
  expect(parseJobSourceLocation('/work/tree/src/a.ts:1', 'work/tree', false)).toBeUndefined()
})

test('Windows drive-absolute spellings are host-specific and never rebound across roots', () => {
  expect(parseJobSourceLocation(String.raw`at main (c:\work\tree\file.ts:23:4)`, 'C:/work/tree', true))
    .toEqual({ path: 'file.ts', line: 23 })
  expect(parseJobSourceLocation('"C:/work/tree/with space/a.ts:12"', 'c:/work/tree', true))
    .toEqual({ path: 'with space/a.ts', line: 12 })
  for (const line of [
    'C:work/tree/file.ts:23', 'D:/work/tree/file.ts:23', '/work/tree/file.ts:23',
    String.raw`\\host\share\work\tree\file.ts:23`, String.raw`\\?\C:\work\tree\file.ts:23`,
    'C:/work/Tree/file.ts:23', 'C:/work/tree/file.ts.:23', '"C:/work/tree/file.ts :23"',
    'C:/work/tree/file.ts:stream:23',
  ]) expect(parseJobSourceLocation(line, 'C:/work/tree', true), line).toBeUndefined()
})
