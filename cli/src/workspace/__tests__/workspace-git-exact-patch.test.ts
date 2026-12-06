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

test('exact patch rejects incomplete replacement, ambiguous encodings and newline metadata', () => {
  const patch = workspaceGitExactPatch(bytes('prior a\nprior b\n'), bytes('next a\nnext b\n'))
  expect(() => patch.select({ lineIds: ['-1', '+1'] })).toThrow(/replacement/)
  for (const text of [bytes('CRLF\r\n'), bytes('no EOF newline'), Buffer.from([255, 10]), Buffer.from([0, 10])])
    expect(() => workspaceGitExactPatch(bytes('old\n'), text)).toThrow()
})
