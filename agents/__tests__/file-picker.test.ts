import { describe, expect, test } from 'bun:test'

import filePicker, {
  createFilePicker,
  extractErrorMessage,
} from '../file-explorer/file-picker'

const completed = {
  receiptId: 'receipt-fixture',
  status: 'completed',
  outcome: 'ok',
  runOutcome: { termination: 'completed' },
}
const child = (value: unknown, agentReceipt: unknown = completed) => ({
  value,
  agentReceipt,
})
const structured = (files: string[], receipt: unknown) => ({
  type: 'structuredOutput',
  value: {
    files: files.map((path) => ({
      path,
      summary: 'legacy-compatible',
      basis: 'live',
    })),
    retrieval: receipt,
  },
})
const receipt = (scope: string[], candidateCount: number, overrides = {}) => ({
  kind: 'file_retrieval_receipt',
  version: 1,
  pathBasis: 'project-relative',
  scope,
  status: candidateCount ? 'complete' : 'empty',
  candidateCount,
  omittedCount: 0,
  observations: [
    { source: 'live', status: 'complete', scope: scope[0] ?? '.' },
  ],
  ...overrides,
})

function picker(
  input: unknown[],
  directories?: string[],
  prompt = 'Find files',
) {
  const generator = createFilePicker().handleSteps!({
    prompt,
    params: directories && { directories },
  } as any)
  expect(generator.next().value).toMatchObject({
    toolName: 'spawn_agents',
    input: { agents: [{ agent_type: 'file-lister', prompt }] },
  })
  const finish = generator.next({
    toolResult: [{ type: 'json', value: input }],
  } as any)
  expect(finish.value).toMatchObject({ toolName: 'set_output' })
  expect(generator.next().done).toBe(true)
  return (finish.value as any).input
}

const message = (text: string, type = 'lastMessage') => ({
  type,
  value: [{ role: 'assistant', content: [{ type: 'text', text }] }],
})

describe('file-picker contract', () => {
  test('keeps its public file projection and existing tool/child restrictions', () => {
    expect(filePicker.id).toBe('file-picker')
    expect(filePicker.outputMode).toBe('structured_output')
    expect(filePicker.includeMessageHistory).toBe(false)
    expect(filePicker.toolNames).toEqual(['spawn_agents', 'set_output'])
    expect(filePicker.spawnableAgents).toEqual(['file-lister'])
    expect(extractErrorMessage({ type: 'error', value: 'failed' })).toBe(
      'failed',
    )
  })

  test('preserves exact typed names and child receipt, including whitespace and extensionless', () => {
    const scope = ['packages/backend']
    const paths = [
      'packages/backend/files/example.ts',
      'packages/backend/.gitignore',
      'packages/backend/Dockerfile',
      'packages/backend/  forêt avec espaces  ',
    ]
    const output = picker(
      [child(structured(paths, receipt(scope, paths.length)))],
      scope,
    )
    expect(output.files.map((file: { path: string }) => file.path)).toEqual(
      paths,
    )
    expect(output.retrieval).toMatchObject({
      status: 'complete',
      child: {
        receiptId: completed.receiptId,
        status: 'completed',
        outcome: 'ok',
        termination: 'completed',
      },
    })
  })

  test('preserves clean empty and upstream cap separately', () => {
    expect(
      picker([child(structured([], receipt([], 0)))]).retrieval.status,
    ).toBe('empty')
    const files = Array.from({ length: 8 }, (_, i) => `src/${i}.ts`)
    expect(
      picker([
        child(
          structured(
            files,
            receipt([], 20, { status: 'partial', omittedCount: 12 }),
          ),
        ),
      ]).retrieval,
    ).toMatchObject({ status: 'partial', candidateCount: 20, omittedCount: 12 })
  })

  test('failed, cancelled or truncated receipts cannot salvage an apparently green snapshot', () => {
    for (const [upstream, status] of [
      [
        {
          ...completed,
          status: 'failed',
          outcome: 'crashed',
          runOutcome: { termination: 'failed' },
        },
        'failed',
      ],
      [
        {
          ...completed,
          status: 'cancelled',
          runOutcome: { termination: 'cancelled' },
        },
        'cancelled',
      ],
      [{ ...completed, status: 'partial', outcome: 'truncated' }, 'partial'],
    ] as const) {
      expect(
        picker([
          child(structured(['src/looks-good.ts'], receipt([], 1)), upstream),
        ]),
      ).toMatchObject({
        files: [],
        retrieval: {
          status,
          child: { status: upstream.status, outcome: upstream.outcome },
        },
      })
    }
    expect(picker([])).toMatchObject({
      files: [],
      retrieval: { status: 'unavailable' },
    })
  })

  test('rejects malformed/unknown typed data and out-of-scope siblings without reinterpreting it as text', () => {
    const scope = ['src']
    for (const pair of [
      child(structured(['src/wrong.ts'], receipt(scope, 1, { version: 2 }))),
      child(structured(['src/first.ts'], receipt(scope, 3))),
      child(
        structured(
          ['src-extra/leak.ts', 'src/../escape', '/tmp/absolute'],
          receipt(scope, 3),
        ),
      ),
    ]) {
      expect(picker([pair], scope)).toMatchObject({
        files: [],
        retrieval: { status: 'failed' },
      })
    }
  })

  test('downlevel typed and text paths are bounded, scoped, and explicitly unverified', () => {
    const output = picker(
      [
        {
          value: message(
            'Files:\n- `files/example.ts`\n- files/Dockerfile\n- files/été notes\n- ../escape.ts\n- /tmp/outside.ts\n- files-extra/leak.ts',
          ),
        },
      ],
      ['files'],
    )
    expect(output).toMatchObject({
      files: [
        { path: 'files/example.ts', basis: 'legacy' },
        { path: 'files/Dockerfile', basis: 'legacy' },
        { path: 'files/été notes', basis: 'legacy' },
      ],
      retrieval: {
        status: 'partial',
        observations: [
          {
            source: 'legacy',
            status: 'unknown',
            reasons: ['unverified_paths'],
          },
        ],
      },
    })
    expect(
      picker(
        [
          child({
            type: 'structuredOutput',
            value: { files: [{ path: 'files/Makefile' }] },
          }),
        ],
        ['files'],
      ),
    ).toMatchObject({
      files: [{ path: 'files/Makefile', basis: 'legacy' }],
      retrieval: { status: 'partial' },
    })
    expect(picker([child(message('Files:'))])).toMatchObject({
      files: [],
      retrieval: { status: 'unavailable' },
    })
  })
})
