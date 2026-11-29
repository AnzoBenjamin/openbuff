import { describe, expect, test } from 'bun:test'

import {
  applyTrustedContextInput,
  renderActiveContextWork,
  restoreActiveContextWork,
} from '../context-work'

import type {
  ActiveContextWork,
  ContextInputSource,
} from '@codebuff/common/types/context-planner'

const scope = 'conversation:worktree'
const input = (
  id: string,
  text: string,
  kind: ContextInputSource['kind'] = 'user',
) => ({
  scope,
  text,
  source: { runId: `run-${id}`, userInputId: `input-${id}`, kind },
})
const apply = (
  current: ActiveContextWork | undefined,
  id: string,
  text: string,
) => applyTrustedContextInput(current, input(id, text))!

describe('active context work', () => {
  test('captures exact middle UTF-16 spans and skips quoted or fenced logs', () => {
    const text = [
      'Fix 🦊 search. The logs said "Start now. Do not edit in quotes." Do not edit `src/é.ts`. ',
      '> Never edit the first quoted file.',
      '> You must edit the second quoted file.',
      '',
      '~~~log',
      'Do not edit the fenced file.',
      '~~~',
      '',
      '  - You must keep 🧪 tests.',
      'An unrelated closing note.',
    ].join('\r\n')
    const admitted = input('1', text)
    const work = applyTrustedContextInput(undefined, admitted)!
    expect(work.goal).toEqual({
      text: 'Fix 🦊 search.',
      source: admitted.source,
    })
    const expected = ['Do not edit `src/é.ts`.', 'You must keep 🧪 tests.']
    expect(work.obligations.map((o) => o.text)).toEqual(expected)
    for (const [index, obligation] of work.obligations.entries()) {
      const sentence = expected[index]
      expect(obligation.source).toEqual({
        ...admitted.source,
        startChar: text.indexOf(sentence),
        endChar: text.indexOf(sentence) + sentence.length,
      })
      expect(
        text.slice(obligation.source.startChar, obligation.source.endChar),
      ).toBe(sentence)
    }
  })

  test('does not treat quoted directives or non-user source kinds as instructions', () => {
    const text = [
      '> Never edit the file.',
      'You must edit the lazy quote continuation.',
      '',
      '```text',
      'You must edit the fenced file.',
      '```',
      '',
      '    Do not edit the indented code sample.',
      'Logs: “First. Never edit the quoted file.”',
      '`You must edit the inline code file.`',
    ].join('\n')
    expect(apply(undefined, '1', text).obligations).toEqual([])
    expect(
      applyTrustedContextInput(undefined, {
        ...input('2', 'Do not edit the file.'),
        source: {
          ...input('2', '').source,
          kind: 'assistant',
        } as unknown as ContextInputSource,
      }),
    ).toBeUndefined()
  })

  test('keeps contradictory sources live and renders a conflict until an explicit correction', () => {
    const first = apply(
      undefined,
      '1',
      'Fix the validation. Do not edit src/foo.ts. Never delete the tests.',
    )
    const second = apply(first, '2', 'You must edit src/foo.ts.')
    expect(renderActiveContextWork(second)?.conflictingActionKeys).toEqual([
      'edit src/foo.ts',
    ])
    expect(second.obligations.map((o) => o.supersededBy)).toEqual([
      undefined,
      undefined,
      undefined,
    ])

    const third = applyTrustedContextInput(
      second,
      input('3', 'Actually, you may edit src/foo.ts.', 'steering'),
    )!
    const correction = third.obligations[3]
    expect(correction.polarity).toBe('allowed')
    expect(correction.source.kind).toBe('steering')
    expect(third.obligations[0]).toEqual({
      ...first.obligations[0],
      supersededBy: correction.id,
    })
    expect(third.obligations[2]).toEqual({
      ...second.obligations[2],
      supersededBy: correction.id,
    })
    expect(third.obligations[1]).toEqual(first.obligations[1])
    expect(renderActiveContextWork(third)?.conflictingActionKeys).toEqual([])
    expect(
      renderActiveContextWork(third)?.obligations.map((o) => o.id),
    ).toEqual([first.obligations[1].id, correction.id])
    expect(first.obligations[0].supersededBy).toBeUndefined()
    expect(restoreActiveContextWork(third, scope)).toEqual(third)
  })

  test('does not equate differently spelled actions and recognizes explicit negative corrections', () => {
    const first = apply(
      undefined,
      '1',
      'Do not edit src/Foo.ts. Never edit src/foo.ts without tests.',
    )
    const next = apply(first, '2', 'Actually, you may edit src/foo.ts.')
    expect(next.obligations.every((o) => !o.supersededBy)).toBe(true)
    const corrected = apply(next, '3', 'Correction: do not edit src/foo.ts.')
    expect(corrected.obligations[2].supersededBy).toBe(
      corrected.obligations[3].id,
    )
    expect(corrected.obligations[3].polarity).toBe('prohibited')
    expect(corrected.obligations[0].supersededBy).toBeUndefined()
  })

  test('ordinary permission does not override a prohibition', () => {
    const work = apply(
      undefined,
      '1',
      'Never run the build. You may run the build.',
    )
    expect(renderActiveContextWork(work)?.conflictingActionKeys).toEqual([
      'run the build',
    ])
  })

  test('does not replace a goal on continuation or compact; isolates a new task', () => {
    expect(apply(undefined, 'empty', '/compact')).toBeUndefined()
    const prior = apply(
      undefined,
      '1',
      'Fix the formatter. Do not change the CLI.',
    )
    expect(apply(prior, '2', 'Please continue.')).toBe(prior)
    expect(apply(prior, '3', '/compact')).toBe(prior)
    const clarifying = apply(
      prior,
      '4',
      'Continue with the current task. You must run tests.',
    )
    expect(clarifying.goal).toEqual(prior.goal)
    const next = apply(
      clarifying,
      '5',
      'New task: Improve the CLI. You must update the CLI.',
    )
    expect(next.goal?.text).toBe('Improve the CLI.')
    expect(next.obligations.map((o) => o.text)).toEqual([
      'You must update the CLI.',
    ])
    expect(next.revision).toBeGreaterThan(clarifying.revision)
    expect(apply(next, '6', 'New task:')).toBe(next)
    expect(
      applyTrustedContextInput(next, {
        ...input('7', 'Fix another checkout.'),
        scope: 'foreign',
      })?.obligations,
    ).toEqual([])
  })

  test('replays are no-ops even after restore, correction, or changed content under the same identity', () => {
    const admitted = input('2', 'Never edit the file.')
    const state = applyTrustedContextInput(
      apply(undefined, '1', 'Fix lint.'),
      admitted,
    )!
    const restored = restoreActiveContextWork(
      apply(state, '3', 'Actually, you may edit the file.'),
      scope,
    )!
    expect(applyTrustedContextInput(restored, admitted)).toBe(restored)
    expect(
      applyTrustedContextInput(restored, {
        ...admitted,
        text: 'New task: Replace everything.',
      }),
    ).toBe(restored)
    expect(apply(restored, '1', 'New task: Replace everything.')).toBe(restored)
    expect(apply(undefined, '2', 'Never edit the file.')).toEqual(
      apply(undefined, '2', 'Never edit the file.'),
    )
  })

  test('restores only internally consistent, bounded, scoped data and clones sources', () => {
    const first = apply(undefined, '1', 'Fix lint. Never edit the file.')
    const work = apply(first, '2', 'You must update the tests.')
    const stored = structuredClone(work)
    const restored = restoreActiveContextWork(stored, scope)!
    expect(restored).toEqual(work)
    stored.goal!.source.runId = 'changed'
    stored.obligations[0].source.startChar = 0
    expect(restored).toEqual(work)
    expect(restoreActiveContextWork(work, 'other-conversation')).toBeUndefined()

    const original = work.obligations[0]
    for (const bad of [
      { ...original, id: 'forged' },
      { ...original, text: 'Never edit the other file.' },
      { ...original, actionKey: 'edit the other file' },
      { ...original, polarity: 'required' },
      { ...original, source: { ...original.source, startChar: -1 } },
      { ...original, source: { ...original.source, endChar: 1e9 } },
      {
        ...original,
        source: { ...original.source, userInputId: 'invalid <id>' },
      },
      { ...original, supersededBy: original.id },
      { ...original, supersededBy: work.obligations[1].id },
    ]) {
      expect(
        restoreActiveContextWork(
          { ...work, obligations: [bad, work.obligations[1]] },
          scope,
        ),
      ).toBeUndefined()
    }
    expect(
      restoreActiveContextWork(
        { ...work, obligations: [original, original] },
        scope,
      ),
    ).toBeUndefined()
    expect(
      restoreActiveContextWork({ ...work, revision: Infinity }, scope),
    ).toBeUndefined()
    expect(
      restoreActiveContextWork({ ...work, revision: 1 }, scope),
    ).toBeUndefined()
    expect(
      restoreActiveContextWork(
        { ...work, obligations: Array(10_000).fill(original) },
        scope,
      ),
    ).toBeUndefined()
  })

  test('preserves cloned immutable archive coordinates for user and steering only', () => {
    for (const kind of ['user', 'steering'] as const) {
      const archivedMessage = {
        role: 'user' as const,
        messageId: 'a'.repeat(64),
      }
      const candidate = input(kind, 'Fix lint. You must run tests.', kind)
      const work = applyTrustedContextInput(undefined, {
        ...candidate,
        source: { ...candidate.source, archivedMessage },
      })!
      const restored = restoreActiveContextWork(work, scope)!
      expect(restored.goal?.source.archivedMessage).toEqual(archivedMessage)
      expect(restored.obligations[0].source.archivedMessage).toEqual(
        archivedMessage,
      )
      expect(restored.obligations[0].source.archivedMessage).not.toBe(
        work.obligations[0].source.archivedMessage,
      )
      archivedMessage.messageId = 'b'.repeat(64)
      expect(work.obligations[0].source.archivedMessage?.messageId).toBe(
        'a'.repeat(64),
      )
    }
    for (const archivedMessage of [
      { role: 'assistant' as const, messageId: 'a'.repeat(64) },
      { role: 'user' as const, messageId: 'A'.repeat(64) },
      { role: 'user' as const, messageId: 'forged' },
    ]) {
      const candidate = input('1', 'Never run tests.')
      const work = applyTrustedContextInput(undefined, {
        ...candidate,
        source: { ...candidate.source, archivedMessage },
      })!
      expect(work.obligations[0].source.archivedMessage).toBeUndefined()
      const original = work.obligations[0]
      expect(
        restoreActiveContextWork(
          {
            ...work,
            obligations: [
              { ...original, source: { ...original.source, archivedMessage } },
            ],
          },
          scope,
        ),
      ).toBeUndefined()
    }
  })

  test('bounds retained history, prefers live obligations, and marks omission', () => {
    let work = apply(
      undefined,
      'initial',
      'Fix lint. Never delete tests. Do not publish the package.',
    )
    for (let i = 0; i < 120; i++) {
      work = apply(
        work,
        String(i),
        i % 2 === 0
          ? 'Actually, you may publish the package.'
          : 'Correction: do not publish the package.',
      )
    }
    const rendered = renderActiveContextWork(work)!
    expect(rendered.obligations.map((o) => o.text)).toEqual([
      'Never delete tests.',
      'Correction: do not publish the package.',
    ])
    expect(rendered.truncated).toBe(true)
    expect(work.obligations.length).toBeLessThan(120)
    expect(restoreActiveContextWork(work, scope)).toEqual(work)
    expect(apply(work, '119', 'New task: Unrelated.')).toBe(work)
  })

  test('never retains a clipped directive or recognized credential', () => {
    const secret = 'sk-abcdefghijklmnopqrstuvwxyz1234567890'
    const work = apply(
      undefined,
      '1',
      [
        'Fix lint.',
        `Never send ${secret}.`,
        'Do not edit ' + 'あ'.repeat(4_000),
        'You must run tests.',
        'x'.repeat(100_000),
        'Never edit outside the scan limit.',
      ].join('\n'),
    )
    expect(work.truncated).toBe(true)
    expect(JSON.stringify(work)).not.toContain(secret)
    expect(work.obligations.map((o) => o.text)).toEqual(['You must run tests.'])
  })
})
