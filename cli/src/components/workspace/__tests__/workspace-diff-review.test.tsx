import { TextAttributes } from '@opentui/core'
import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'

import { initializeThemeStore } from '../../../hooks/use-theme'
import { createTextDocument } from '../../../utils/output-document'
import { textDisplayOffset } from '../../../utils/text-boundaries'
import { buildWorkspaceDiffReview, WORKSPACE_DIFF_SPLIT_MIN_WIDTH, WorkspaceDiffReview, workspaceDiffReviewLineCount, workspaceDiffReviewVisibleOffsets } from '../workspace-diff-review'

const documentFor = (text: string, options: Partial<Parameters<typeof createTextDocument>[0]> = {}) =>
  createTextDocument({ id: 'fixture', title: 'sample.txt', kind: 'diff', landmarks: [], text, ...options })
const patch = [
  'diff --git a/sample.txt b/sample.txt',
  'index 1234567..2345678 100644',
  '--- a/sample.txt',
  '+++ b/sample.txt',
  '@@ -9,2 +40,2 @@ heading',
  ' unchanged',
  '--- old text',
  '+++ new text',
  '\\ No newline at end of file',
  '@@ -75 +80,0 @@',
  '-last of old',
  '@@ -92,0 +98 @@',
  '+last of new',
  '',
].join('\n')
const body = (row: ReturnType<typeof buildWorkspaceDiffReview>['rows'][number]) =>
  row.cells.map(cell => cell.text).join(' ')
const emphasized = (row: ReturnType<typeof buildWorkspaceDiffReview>['rows'][number]) =>
  row.cells.flatMap(({ text, emphasis }) => emphasis ? [text.slice(emphasis.start, emphasis.end)] : [])

const replacement = [
  '@@ -14,2 +21,2 @@ function',
  ' two  spaces',
  '-  x = 👩🏽‍💻;\t ',
  '+  x = 👩🏻‍💻;\t ',
  '',
].join('\n')
const longContext = [
  '@@ -10,16 +20,16 @@',
  ...Array.from({ length: 8 }, (_, i) => ` before ${i + 1}`),
  '-let name = "old";',
  '+let name = "new";',
  ...Array.from({ length: 7 }, (_, i) => ` after ${i + 1}`),
  '@@ -200 +900 @@',
  '-other old',
  '+other new',
  '',
].join('\n')

test('emphasizes grapheme-safe changes without pairing away rows or marking patch syntax as whitespace', () => {
  const document = documentFor(replacement)
  const props = { document, start: 0, count: 4, selection: { anchor: 3, line: 2 }, split: true }
  const wide = buildWorkspaceDiffReview({ ...props, width: 100, showWhitespace: true })
  const narrow = buildWorkspaceDiffReview({ ...props, width: 32, showWhitespace: true })
  const plain = buildWorkspaceDiffReview({ ...props, width: 32 })
  expect([wide.layout, narrow.layout]).toEqual(['split', 'unified'])
  for (const view of [wide, narrow, plain]) {
    expect(view.rows.map(({ offset, oldLine, newLine, marker }) => [offset, oldLine, newLine, marker])).toEqual([
      [0, undefined, undefined, ' '], [1, 14, 21, ' '], [2, 15, undefined, '›'], [3, undefined, 22, '◆'],
    ])
    expect(view.rows.map(emphasized)).toEqual([[], [], ['👩🏽‍💻'], ['👩🏻‍💻']])
  }
  for (const view of [wide, narrow]) {
    expect(body(view.rows[0]!)).toContain('@@ -14,2 +21,2 @@ function')
    expect(body(view.rows[1]!)).toContain(' two··spaces')
    expect(body(view.rows[2]!)).toContain('-··x·=·👩🏽‍💻;→····')
    expect(body(view.rows[3]!)).toContain('+··x·=·👩🏻‍💻;→····')
  }
  expect(body(plain.rows[2]!)).toContain('-  x = 👩🏽‍💻;     ')
  expect(buildWorkspaceDiffReview({ ...props, start: 3, count: 1, width: 32 }).rows).toEqual([plain.rows[3]!])
  expect(document.text).toBe(replacement)
  expect(document.copyLine(2)).toBe('-  x = 👩🏽‍💻;\t ')
  expect(document.copyLine(3)).toBe('+  x = 👩🏻‍💻;\t ')
  for (let width = 1; width <= 32; width++) {
    const { rows } = buildWorkspaceDiffReview({ ...props, start: 2, count: 2, width, showWhitespace: true })
    for (const [row, emoji] of rows.map((row, i) => [row, i ? '👩🏻‍💻' : '👩🏽‍💻'] as const)) {
      const text = body(row)
      if (/[👩🏽🏻💻\u200d]/u.test(text)) expect(text).toContain(emoji)
      expect(row.cells.every(cell => textDisplayOffset(cell.text, cell.text.length) <= cell.width)).toBe(true)
      expect(emphasized(row).every(piece => piece === emoji)).toBe(true)
    }
  }
})

test('emphasizes a one-sided insertion, but avoids guesses on ambiguous, unsafe or oversized pairs', () => {
  const build = (text: string, options?: Partial<Parameters<typeof createTextDocument>[0]>) =>
    buildWorkspaceDiffReview({ document: documentFor(text, options), start: 0, count: 30, width: 76, showWhitespace: true, foldContext: true })
  expect(build('@@ -1 +1 @@\n-path-test\n+path-new-test\n').rows.map(emphasized)).toEqual([[], [], ['new-']])
  for (const text of [
    '@@ -1 +1 @@\n+path-new-test\n-path-test\n',
    '@@ -1,2 +1 @@\n-path-old-test\n-path-older-test\n+path-new-test\n',
    '@@ -1 +1,2 @@\n-path-old-test\n+path-new-test\n+path-newer-test\n',
    '@@ -1 +1 @@\n-path-old-test\n\\ No newline at end of file\n+path-new-test\n',
    '@@ -1,2 +1 @@\n-path-old-test\n+path-new-test\nmalformed',
    '@@ -1 +1 @@\n-path-old-test\n+path-new-test\n+overflow',
    '@@ -1 +1 @@\n-path-\x1b[31mold-test\n+path-new-test\n',
    `@@ -1 +1 @@\n-path-old${'x'.repeat(2000)}\n+path-new${'x'.repeat(2000)}\n`,
    '-path-old-test\n+path-new-test\n',
  ]) expect(build(text).rows.flatMap(emphasized)).toEqual([])
  expect(build('@@ -1 +1 @@\n- old file\n+ partial line', { availability: 'limited' }).rows.map(body)).toEqual([
    expect.stringContaining('@@ -1 +1 @@'), expect.stringContaining('- old file'), expect.stringContaining('+ partial line…'),
  ])
  expect(build('diff --cc sample.txt\n@@@ -1 +1 +1 @@@\n++combined\t payload\n').rows.at(-1)!.cells.at(-1)!.text).toBe('++combined     payload')
})

test('folds only the middle of context runs, with immutable offsets and reversible navigation', () => {
  const document = documentFor(longContext)
  const props = { document, start: 0, count: 50 }
  const offsets = workspaceDiffReviewVisibleOffsets(document, true)
  expect(offsets.map(({ offset, foldedEnd }) => [offset, foldedEnd])).toEqual([
    [0, undefined], [1, undefined], [2, undefined], [3, 6], [7, undefined], [8, undefined], [9, undefined],
    [10, undefined], [11, undefined], [12, undefined], [13, 15], [16, undefined], [17, undefined],
    [18, undefined], [19, undefined], [20, undefined],
  ])
  expect(Object.isFrozen(offsets) && offsets.every(Object.isFrozen)).toBe(true)
  for (const width of [32, 100]) {
    const folded = buildWorkspaceDiffReview({ ...props, width, foldContext: true, split: true, selection: { anchor: 2, line: 10 } })
    const expanded = buildWorkspaceDiffReview({ ...props, width, foldContext: false, split: true })
    expect(folded.lineCount).toBe(21)
    expect(folded.rows.map(row => [row.offset, row.foldedEnd])).toEqual(offsets.map(row => [row.offset, row.foldedEnd]))
    expect(folded.rows[3]).toMatchObject({ kind: 'fold', oldLine: undefined, newLine: undefined, marker: ' ' })
    expect(body(folded.rows[3]!)).toContain('4 unchanged lines folded')
    expect(folded.rows[7]).toMatchObject({ kind: 'add', offset: 10, newLine: 28, marker: '›' })
    expect(folded.rows[13]).toMatchObject({ kind: 'hunk', offset: 18 })
    expect(buildWorkspaceDiffReview({ ...props, width, foldContext: true, split: true, start: 12, count: 3 }).rows).toEqual(folded.rows.slice(12, 15))
    expect(expanded.rows.map(({ offset }) => offset)).toEqual(Array.from({ length: 21 }, (_, index) => index))
    expect(expanded.rows[3]).toMatchObject({ kind: 'context', offset: 3, oldLine: 12, newLine: 22 })
    expect(body(expanded.rows[3]!)).toContain('before 3')
  }
  expect(workspaceDiffReviewVisibleOffsets(document, false).map(row => row.offset)).toEqual(Array.from({ length: 21 }, (_, i) => i))
  expect(document.text).toBe(longContext)
  expect(document.copyLine(10)).toBe('+let name = "new";')
})

test('never folds context from a malformed, partial or unsupported hunk', () => {
  const context = ' unchanged\n'.repeat(7)
  for (const [text, options] of [
    [`@@ -1,8 +1,8 @@\n${context}malformed\n-over\n`, {}],
    [`@@ -1,7 +1,7 @@\n${context}+over\n`, {}],
    [`@@ -1,8 +1,8 @@\n${context} partial`, { availability: 'limited' }],
    [`@@@ -1,7 -1,7 +1,7 @@@\n${context}`, {}],
  ] as const) {
    const document = documentFor(text, options)
    expect(workspaceDiffReviewVisibleOffsets(document, true)).toEqual(workspaceDiffReviewVisibleOffsets(document, false))
    const view = buildWorkspaceDiffReview({ document, start: 0, count: 50, width: 85, showWhitespace: true, foldContext: true })
    expect(body(view.rows[1]!)).toContain(' unchanged')
    expect(body(view.rows.at(-1)!)).toContain(text.trimEnd().split('\n').at(-1)!)
  }
})

test('maps retained raw offsets to independent old/new coordinates across hunks', () => {
  const document = documentFor(patch)
  const result = buildWorkspaceDiffReview({ document, start: 0, count: 50, width: 72 })
  expect(result.lineCount).toBe(13) // A terminating LF is not another patch row.
  expect(workspaceDiffReviewLineCount(document)).toBe(13)
  expect(result.rows.map(row => [row.offset, row.kind, row.oldLine, row.newLine])).toEqual([
    [0, 'header', undefined, undefined],
    [1, 'header', undefined, undefined],
    [2, 'header', undefined, undefined],
    [3, 'header', undefined, undefined],
    [4, 'hunk', undefined, undefined],
    [5, 'context', 9, 40],
    [6, 'remove', 10, undefined],
    [7, 'add', undefined, 41],
    [8, 'newline', undefined, undefined],
    [9, 'hunk', undefined, undefined],
    [10, 'remove', 75, undefined],
    [11, 'hunk', undefined, undefined],
    [12, 'add', undefined, 98],
  ])
  expect(buildWorkspaceDiffReview({ document, start: 6, count: 3, width: 72 }).rows).toEqual(result.rows.slice(6, 9))
})

test('split uses honest sides, keeps the same offset and reverse selection on resize', () => {
  const props = { document: documentFor(patch), start: 5, count: 4, split: true, selection: { anchor: 7, line: 5 } }
  const wide = buildWorkspaceDiffReview({ ...props, width: 101 })
  const narrow = buildWorkspaceDiffReview({ ...props, width: 55 })
  expect(wide.layout).toBe('split')
  expect(narrow.layout).toBe('unified')
  expect(buildWorkspaceDiffReview({ ...props, width: WORKSPACE_DIFF_SPLIT_MIN_WIDTH }).layout).toBe('split')
  expect(buildWorkspaceDiffReview({ ...props, width: WORKSPACE_DIFF_SPLIT_MIN_WIDTH - 1 }).layout).toBe('unified')
  for (const view of [wide, narrow]) {
    expect(view.rows.map(row => [row.offset, row.marker])).toEqual([[5, '›'], [6, '◆'], [7, '◆'], [8, ' ']])
    for (const row of view.rows) expect(row.cells.reduce((sum, cell) => sum + cell.width, 0)).toBe(view.width)
  }
  const [context, removed, added] = wide.rows.map(body)
  expect(context!.split('│').map(side => side.includes('unchanged'))).toEqual([true, true])
  expect(removed!.split('│').map(side => side.includes('--- old text'))).toEqual([true, false])
  expect(added!.split('│').map(side => side.includes('+++ new text'))).toEqual([false, true])
  expect(body(narrow.rows[2]!)).toMatch(/41\s+\+\+\+ new text/)
  const tiny = buildWorkspaceDiffReview({ ...props, start: 7, count: 1, width: 1, selection: undefined })
  expect(body(tiny.rows[0]!)).toBe('+')
})

test('mode, binary, combined and raw previews stay unnumbered without fabricated sides', () => {
  const mode = buildWorkspaceDiffReview({ document: documentFor('diff --git a/f b/f\nold mode 100644\nnew mode 100755\n'), start: 0, count: 20, width: 100, split: true })
  expect(mode.layout).toBe('unified')
  expect(mode.rows.map(row => row.kind)).toEqual(['header', 'mode', 'mode'])
  expect(body(mode.rows[2]!)).toContain('new mode 100755')
  const binary = buildWorkspaceDiffReview({ document: documentFor('diff --git a/f b/f\nBinary files a/f and b/f differ\ndiff --git a/g b/g\nGIT binary patch\nliteral 7\nopaque-fixture\n'), start: 0, count: 20, width: 100, split: true })
  expect(binary.layout).toBe('unified')
  expect(binary.rows.map(row => row.kind)).toEqual(['header', 'binary', 'header', 'binary', 'binary', 'binary'])
  expect(body(binary.rows[1]!)).toContain('Binary files differ')
  expect(body(binary.rows[3]!)).toContain('Binary patch')
  expect(binary.rows.map(body).join('')).not.toContain('opaque-fixture')
  for (const text of ['+raw preview\n-second line\n', 'diff --cc sample.txt\n@@@ -1 +2 +3 @@@\n++merged\n']) {
    const fallback = buildWorkspaceDiffReview({ document: documentFor(text), start: 0, count: 10, width: 100, split: true })
    expect(fallback.layout).toBe('unified')
    expect(fallback.rows.every(row => row.oldLine === undefined && row.newLine === undefined)).toBe(true)
    expect(body(fallback.rows.at(-1)!)).toContain(text.trimEnd().split('\n').at(-1)!)
  }
})

test('malformed counts, unexpected body rows and a partial final line never invent coordinates', () => {
  const document = documentFor([
    '@@ -9007199254740991,2 +3 @@', '-fallback',
    '@@ -0,1 +3 @@', '+fallback',
    '@@ -3,0 +20,1 @@', '+kept', '+overflow',
    '@@ -30,2 +24,2 @@', ' context', 'malformed', '-fallback',
    '@@ -4 +7 @@', '-complete', '+partial',
  ].join('\n'), { availability: 'limited' })
  const view = buildWorkspaceDiffReview({ document, start: 0, count: 50, width: 80 })
  expect(view.rows.map(row => row.kind)).toEqual([
    'fallback', 'fallback', 'fallback', 'fallback', 'hunk', 'add', 'fallback',
    'hunk', 'context', 'fallback', 'fallback', 'hunk', 'remove', 'fallback',
  ])
  expect(view.rows.filter(row => row.oldLine !== undefined || row.newLine !== undefined)
    .map(row => [row.offset, row.oldLine, row.newLine])).toEqual([[5, undefined, 20], [8, 30, 24], [12, 4, undefined]])
  expect(body(view.rows[13]!)).toContain('+partial…')
  expect(buildWorkspaceDiffReview({ document: documentFor('@@ -4 +7 @@\r\n-old\r\n+new'), start: 2, count: 1, width: 80 }).rows[0]!.newLine).toBe(7)
})

test('bounds scan, viewport rows and projection widths while leaving source data untouched', () => {
  const altered = '+\x1b]0;fixture-title\x07\x1b[32m界界\u202E\u009b\u2028\t end'
  const document = documentFor(`@@ -0,0 +1 @@\n${altered}\n`)
  const view = buildWorkspaceDiffReview({ document, start: 1, count: 1, width: 10 })
  expect(body(view.rows[0]!)).toContain('+界')
  expect(body(view.rows[0]!)).not.toMatch(/fixture-title|\x1b|\u202e|\u009b|\u2028|\t/)
  expect(view.rows[0]!.cells.every(cell => textDisplayOffset(cell.text, cell.text.length) <= cell.width)).toBe(true)
  expect(document.text).toBe(`@@ -0,0 +1 @@\n${altered}\n`)
  expect(document.copyLine(1)).toBe(altered)
  const large = documentFor(`${'abcdef\n'.repeat(40_000)}later fixture`)
  const bounded = buildWorkspaceDiffReview({ document: large, start: 0, count: 1e9, width: 1e9 })
  expect(bounded.lineCount).toBeLessThan(large.lineCount)
  expect(bounded.rows.length).toBeLessThanOrEqual(512)
  expect(bounded.width).toBeLessThanOrEqual(1024)
  expect(buildWorkspaceDiffReview({ document: large, start: 1e9, count: 1, width: 80 }).rows).toEqual([])
})

test('maps an ordinary Git capture with space-containing names and an unterminated source line', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openbuff-review-diff-'))
  try {
    const config = join(root, 'empty.gitconfig')
    await Promise.all([
      writeFile(config, ''),
      writeFile(join(root, 'before sample'), 'context\n\nold'),
      writeFile(join(root, 'after sample'), 'context\n\nnew'),
    ])
    const git = Bun.spawnSync(['git', '-c', 'diff.suppressBlankEmpty=true', 'diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv', '--', 'before sample', 'after sample'], {
      cwd: root,
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^git_/i.test(name))), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config, LC_ALL: 'C' },
    })
    if (git.exitCode !== 1) throw new Error(`Git fixture exited ${git.exitCode}: ${git.stderr.toString()}`)
    const document = documentFor(git.stdout.toString())
    const view = buildWorkspaceDiffReview({ document, start: 0, count: 20, width: 80 })
    expect(document.text).toContain(' context\n\n-old')
    expect(view.rows.map(row => row.kind)).toEqual(['header', 'header', 'header', 'header', 'hunk', 'context', 'context', 'remove', 'newline', 'add', 'newline'])
    expect(view.rows.slice(5).map(row => [row.offset, row.oldLine, row.newLine])).toEqual([
      [5, 1, 1], [6, 2, 2], [7, 3, undefined], [8, undefined, undefined], [9, undefined, 3], [10, undefined, undefined],
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('withholds pending, unavailable and known protected captures', () => {
  const payload = 'do not render this fixture'
  for (const options of [{ availability: 'pending' }, { availability: 'unavailable' }, { title: '.env.local' }, {
    provenance: { source: 'capture', freshness: 'captured', exact: true, identity: 'nested/.aws/config' },
  }] as const) {
    expect(buildWorkspaceDiffReview({ document: documentFor(payload, options), start: 0, count: 10, width: 80 }).rows).toEqual([])
  }
  expect(buildWorkspaceDiffReview({ document: documentFor(payload, { title: '.env.example' }), start: 0, count: 10, width: 80 }).rows).toHaveLength(1)
})

const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test
renderTest('OpenTUI paints one selected visual row per patch offset without wrapping a split', async () => {
  initializeThemeStore()
  const { testRender } = await import('@opentui/react/test-utils')
  const props = { document: documentFor(patch), start: 5, count: 4, width: 100, split: true, selection: { anchor: 7, line: 5 } }
  let setup!: Awaited<ReturnType<typeof testRender>>
  await React.act(async () => { setup = await testRender(<WorkspaceDiffReview {...props} />, { width: 100, height: 6 }) })
  try {
    await React.act(async () => { await setup.renderOnce() })
    const [context, removed, added, marker, rest] = setup.captureCharFrame().split('\n')
    expect(context).toMatch(/^›\s+9\s+unchanged\s+│\s+40\s+unchanged/)
    expect(removed).toMatch(/^◆\s+10\s+--- old text\s+│\s*$/)
    expect(added).toMatch(/^◆\s+│\s+41\s+\+\+\+ new text/)
    expect(marker).toContain('No newline at end of file')
    expect(rest?.trim()).toBe('')
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})

renderTest('OpenTUI paints emphasis and whitespace in both layouts and expands real context rows', async () => {
  initializeThemeStore()
  const { testRender } = await import('@opentui/react/test-utils')
  for (const width of [32, 100]) {
    const foldedProps = { document: documentFor(longContext), start: 3, count: 5, width, split: true, showWhitespace: true, foldContext: true }
    let expand!: () => void
    function Harness() {
      const [folded, setFolded] = React.useState(true)
      expand = () => setFolded(false)
      return <WorkspaceDiffReview {...foldedProps} foldContext={folded} showWhitespace={folded} />
    }
    let setup!: Awaited<ReturnType<typeof testRender>>
    await React.act(async () => { setup = await testRender(<Harness />, { width, height: 6 }) })
    try {
      await React.act(async () => { await setup.renderOnce() })
      const [summary, context, , old, added] = setup.captureCharFrame().split('\n')
      expect(summary).toContain('4 unchanged lines folded')
      expect(context).toContain('before·7')
      expect(old).toContain('-let·name·=·"old";')
      expect(added).toContain('+let·name·=·"new";')
      const spans = setup.captureSpans().lines
      expect(spans[3]?.spans.filter(span => span.attributes & TextAttributes.BOLD).map(span => span.text)).toEqual(['old'])
      expect(spans[4]?.spans.filter(span => span.attributes & TextAttributes.BOLD).map(span => span.text)).toEqual(['new'])
      await React.act(async () => expand())
      await React.act(async () => { await setup.renderOnce() })
      const expanded = setup.captureCharFrame()
      expect(expanded).toContain('before 3')
      expect(expanded).not.toContain('folded')
      expect(expanded).not.toContain('·')
    } finally {
      await React.act(async () => setup.renderer.destroy())
    }
  }
})
