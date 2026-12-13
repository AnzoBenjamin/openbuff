import { expect, test } from 'bun:test'

import { workspaceGitExactPatch } from '../workspace-git-exact-patch'

const bytes = (text: string) => Buffer.from(text)

test('exact patch applies selected insertion and deletion positions without fuzzy matching', () => {
  const patch = workspaceGitExactPatch(bytes('\ufefffirst\nremoved a\nremoved b\nanchor\nlast\n'),
    bytes('\ufefffirst\nanchor\nadded a\nadded b\nlast\n'))
  const ids = patch.hunks.flatMap(hunk => hunk.lines.map(line => line.id))
  expect(ids).toEqual(['-2', '-3', '+3', '+4'])
  expect(patch.select({ lineIds: ['-3', '+4'] }).toString()).toBe('\ufefffirst\nremoved a\nanchor\nadded b\nlast\n')
  expect(patch.select({ hunkId: 'h1' }).toString()).toBe('\ufefffirst\nanchor\nadded a\nadded b\nlast\n')
  expect(() => patch.select({ lineIds: ['-2', '-2'] })).toThrow(/unique/)
  expect(() => patch.select({ lineIds: ['-20'] })).toThrow(/exact patch/)
})

test('adjacent replacements with distinct stable keys are independently selectable in either direction', () => {
  const before = 'export const retries = 1\nexport const delay = 5\nexport const name = "queue"\n'
  const after = 'export const retries = 3\nexport const delay = 15\nexport const name = "queue"\n'
  for (const [from, to] of [[before, after], [after, before]] as const) {
    const patch = workspaceGitExactPatch(bytes(from), bytes(to))
    const [hunk] = patch.hunks
    expect(hunk!.lines.map(line => line.atomId)).toEqual(['a1', 'a1', 'a2', 'a2'])
    expect(patch.select({ lineIds: ['-1', '+1'] }).toString()).toBe(to.split('\n')[0] + from.slice(from.indexOf('\n')))
    expect(patch.select({ lineIds: ['-2', '+2'] }).toString()).toBe(from.split('\n')[0] + to.slice(to.indexOf('\n')))
    expect(patch.select({ hunkId: hunk!.id })).toEqual(bytes(to))
    expect(() => patch.select({ lineIds: ['-1', '+2'] })).toThrow(/replacement/)
    expect(() => patch.select({ lineIds: ['+1'] })).toThrow(/replacement/)
  }
})

test('repeated keys, reordered assignments and uneven blocks stay atomic', () => {
  for (const [before, after] of [
    ['x = 1\nx = 2\n', 'x = 3\nx = 4\n'],
    ['x = 1\ny = 2\n', 'y = 3\nx = 4\n'],
    ['x = 1\ny = 2\n', 'x = 3\ny = 4\nz = 5\n'],
    ['same\nsame\n', 'edited\nedited\n'],
  ] as const) {
    const patch = workspaceGitExactPatch(bytes(before), bytes(after))
    expect(() => patch.select({ lineIds: ['-1', '+1'] })).toThrow(/replacement/)
    expect(patch.select({ hunkId: 'h1' })).toEqual(bytes(after))
  }
})

test('exact patch rejects incomplete replacement, ambiguous encodings and newline metadata', () => {
  const patch = workspaceGitExactPatch(bytes('prior a\nprior b\n'), bytes('next a\nnext b\n'))
  expect(() => patch.select({ lineIds: ['-1', '+1'] })).toThrow(/replacement/)
  for (const text of [bytes('CRLF\r\n'), bytes('no EOF newline'), Buffer.from([255, 10]), Buffer.from([0, 10])])
    expect(() => workspaceGitExactPatch(bytes('old\n'), text)).toThrow()
})
