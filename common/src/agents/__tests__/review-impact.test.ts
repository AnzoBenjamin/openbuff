import { describe, expect, test } from 'bun:test'

import { buildReviewImpactPacket, resolveReviewImpact } from '../review-impact'
import { selectSpecialistReviewers } from '../specialist-risk-router'

test('host-observed untracked text participates in triage without exposing other paths', () => {
  const packet = buildReviewImpactPacket(['bin/retry', '.env'], { addedText: [
    { path: 'bin/retry', text: '#!/bin/sh\nretry_until_success\n' },
    { path: '.env', text: 'PRIVATE=fixture\n' },
    { path: 'foreign.ts', text: 'foreign fixture' },
  ] })
  expect(packet.changes).toEqual([{
    id: 'C1', path: 'bin/retry', oldLine: 0, newLine: 1, patch: '+#!/bin/sh\n+retry_until_success\n+',
  }])
  expect(resolveReviewImpact(packet, report([cite('reliability')])).routes).toMatchObject([
    { path: 'bin/retry', agent: 'reliability-reviewer' },
  ])
})

const diff = (path: string, removed: string, added: string) =>
  `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -7 +7 @@\n-${removed}\n+${added}\n`
const packet = (files: string[], patch: string, truncated = false) =>
  buildReviewImpactPacket(files, {
    diff: patch,
    diffBasis: 'worktree-vs-head',
    truncated,
  })

function report(citations: unknown[], assessed = ['C1']) {
  return [
    {
      type: 'json',
      value: {
        family: 'review-impact',
        schemaVersion: 1,
        assessed,
        recommendations: citations,
      },
    },
  ]
}

const cite = (risk: string, evidenceId = 'C1') => ({
  risk,
  evidenceId,
  reason: 'The changed behavior reaches the caller.',
})

describe('evidence-led specialist routing', () => {
  test.each(['hooks/focus.elm', 'engine/controller', 'pkg/widget.screen'])(
    'retains and routes an actual text delta in %s without a language or prompt keyword',
    (file) => {
      const scope = [file]
      const evidence = packet(
        scope,
        diff(file, 'activate = restoreFocus', 'activate = noop'),
      )
      expect(
        selectSpecialistReviewers({
          files: scope,
          requirements: 'Make the change.',
        }),
      ).not.toContain('accessibility-reviewer')
      expect(evidence.changes).toMatchObject([
        {
          id: 'C1',
          path: file,
          oldLine: 7,
          newLine: 7,
          patch: '-activate = restoreFocus\n+activate = noop',
        },
      ])
      expect(
        resolveReviewImpact(evidence, report([cite('accessibility')])),
      ).toEqual({
        status: 'complete',
        routes: [
          {
            agent: 'accessibility-reviewer',
            path: file,
            evidenceId: 'C1',
            reason: 'The changed behavior reaches the caller.',
          },
        ],
      })
    },
  )

  test('clean scoped evidence can abstain instead of using misleading wording', () => {
    const file = 'ui/Dialog.tsx'
    const evidence = packet(
      [file],
      diff(
        file,
        '// accessibility layout original',
        '// accessibility layout revised',
      ),
    )
    expect(
      selectSpecialistReviewers({
        files: [file],
        requirements: 'Check layout and accessibility.',
      }),
    ).toContain('ux-visual-reviewer')
    expect(resolveReviewImpact(evidence, report([]))).toEqual({
      status: 'complete',
      routes: [],
    })
  })

  test('never admits unscoped or sensitive text and rejects fabricated citations', () => {
    const evidence = packet(
      ['engine/visible.zig', '.env'],
      diff('engine/visible.zig', 'call()', 'return 0') +
        diff('unrelated.zig', 'before', 'PRIVATE_UNRELATED') +
        diff('.env', 'before', 'PRIVATE_ENV'),
    )
    expect(JSON.stringify(evidence)).not.toContain('PRIVATE_')
    expect(
      resolveReviewImpact(evidence, report([cite('accessibility', 'C2')])),
    ).toEqual({ status: 'invalid', routes: [] })
    expect(
      resolveReviewImpact(evidence, report([cite('unsupported-agent')])),
    ).toEqual({ status: 'invalid', routes: [] })
  })

  test('keeps partial, unrepresented and stale-basis cases distinct from no risk', () => {
    const file = 'engine/state.nu'
    const evidence = packet(
      [file, 'new-untracked', 'binary.bin'],
      diff(file, 'return retry()', 'return cancel()'),
      true,
    )
    expect(evidence.omittedPaths).toEqual(['new-untracked', 'binary.bin'])
    expect(
      resolveReviewImpact(evidence, report([cite('reliability')])),
    ).toMatchObject({
      status: 'partial',
      routes: [{ agent: 'reliability-reviewer' }],
    })
    expect(resolveReviewImpact(evidence, report([], []))).toEqual({
      status: 'partial',
      routes: [],
    })
    expect(
      buildReviewImpactPacket([file], {
        diff: diff(file, 'a', 'b'),
        diffBasis: 'last-commit',
      }).changes,
    ).toEqual([])
  })

  test('handles removed lines and header-like source without confusing paths', () => {
    const removed =
      'diff --git a/core old b/core old\n--- a/core old\t\n+++ /dev/null\n@@ -2 +0,0 @@\n---- a/unrelated\n'
    const evidence = packet(['core old'], removed)
    expect(evidence.changes).toMatchObject([
      { path: 'core old', oldLine: 2, newLine: 0, patch: '---- a/unrelated' },
    ])
    expect(
      packet(
        ['core old'],
        removed.replace('@@ -2 +0,0 @@', '@@ -2,2 +0,0 @@'),
        true,
      ).changes,
    ).toEqual([])
  })
})
