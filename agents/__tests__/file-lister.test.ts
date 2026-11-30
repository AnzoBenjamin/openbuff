import { describe, expect, test } from 'bun:test'

import { createFileLister } from '../file-explorer/file-lister'

const inventory = (rootPath: string, filePaths: string[], options = {}) => ({
  path: rootPath,
  type: 'directory',
  inventory: {
    kind: 'read_subtree_inventory',
    version: 1,
    mode: 'paths',
    pathBasis: 'project-relative',
    rootPath,
    filePaths,
    provenance: 'live',
    status: 'complete',
    omissions: [],
    ...options,
  },
})
const result = (value: unknown) =>
  ({ toolResult: [{ type: 'json', value }] }) as any
function lister(
  directories?: string[],
  prompt: string | undefined = 'Find router',
) {
  return createFileLister().handleSteps!({
    prompt,
    params: directories ? { directories } : {},
  } as any)
}

describe('file-lister local retrieval contract', () => {
  test('uses project-relative entries without parsing rendered trees, dedupes, ranks and reports caps', () => {
    const generator = lister(['packages/backend', 'packages/peer'])
    expect(generator.next().value).toMatchObject({
      toolName: 'query_index',
      input: { pathPrefixes: ['packages/backend', 'packages/peer'] },
    })
    expect(
      generator.next(
        result({
          kind: 'query_index_result',
          schemaVersion: 1,
          status: { state: 'disabled' },
          results: [],
        }),
      ).value,
    ).toMatchObject({
      toolName: 'read_subtree',
      input: { mode: 'paths', paths: ['packages/backend', 'packages/peer'] },
    })
    const primary = [
      'packages/backend/assets/  contrôle  ',
      'packages/backend/files/router.ts',
      'packages/backend/notes 2026',
    ]
    const output = generator.next(
      result([
        inventory('packages/backend', [
          ...primary,
          primary[0],
          ...Array.from({ length: 7 }, (_, i) => `packages/backend/${i}.ts`),
        ]),
        inventory('packages/peer', [], {
          status: 'partial',
          omissions: ['node_limit'],
        }),
      ]),
    ).value
    expect(output).toMatchObject({
      toolName: 'set_output',
      input: {
        files: [
          expect.objectContaining({ path: primary[1] }),
          ...Array.from({ length: 7 }, () => expect.any(Object)),
        ],
        retrieval: {
          status: 'partial',
          candidateCount: 10,
          omittedCount: 2,
          observations: expect.arrayContaining([
            { source: 'index', status: 'unavailable' },
            {
              source: 'live',
              scope: 'packages/peer',
              status: 'partial',
              reasons: ['node_limit'],
            },
          ]),
        },
      },
    })
  })

  test('verifies stale and related index paths with bounded stat, not a tree scan', () => {
    const generator = lister(['lib'])
    generator.next()
    expect(
      generator.next(
        result({
          kind: 'query_index_result',
          schemaVersion: 1,
          status: { state: 'stale', stale: true },
          snapshot: { snapshotId: 'snap' },
          results: [
            {
              path: 'lib/deleted',
              relatedFiles: [
                { path: 'lib/live' },
                { path: 'elsewhere/hidden' },
              ],
            },
          ],
        }),
      ).value,
    ).toMatchObject({
      toolName: 'read_subtree',
      input: { mode: 'stat', paths: ['lib/deleted', 'lib/live'] },
    })
    const output = generator.next(
      result([
        { path: 'lib/deleted', error: { code: 'not_found' } },
        {
          ...inventory('lib/live', ['lib/live'], { mode: 'stat' }),
          type: 'file',
        },
      ]),
    ).value
    expect(output).toMatchObject({
      toolName: 'set_output',
      input: {
        files: [{ path: 'lib/live', basis: 'index_verified', summary: 'live' }],
        retrieval: {
          status: 'partial',
          observations: expect.arrayContaining([
            { source: 'index', status: 'stale', snapshotId: 'snap' },
            {
              source: 'verification',
              status: 'partial',
              reasons: ['not_found'],
            },
          ]),
        },
      },
    })
  })

  test('never treats malformed, downlevel or omitted subtree inventory as confirmed empty', () => {
    for (const value of [
      null,
      [{ path: '.', type: 'directory', printedTree: '' }],
      [inventory('.', [], { status: 'complete', omissions: ['entry_limit'] })],
    ]) {
      const generator = lister(undefined, '')
      expect(generator.next().value).toMatchObject({ toolName: 'read_subtree' })
      expect(generator.next(result(value)).value).toMatchObject({
        toolName: 'set_output',
        input: {
          files: [],
          retrieval: {
            status: expect.stringMatching(/^(partial|failed|unavailable)$/),
          },
        },
      })
    }
  })

  test('does not broaden invalid scope and reports the directory cap', () => {
    expect(lister(['/abs', '../escape', 'src/**']).next().value).toMatchObject({
      toolName: 'set_output',
      input: { files: [], retrieval: { status: 'failed' } },
    })
    const requested = Array.from({ length: 9 }, (_, i) => `d${i}`)
    const generator = lister(requested, '')
    expect(generator.next().value).toMatchObject({
      toolName: 'read_subtree',
      input: { paths: requested.slice(0, 8) },
    })
    expect(
      generator.next(
        result(requested.slice(0, 8).map((path) => inventory(path, []))),
      ).value,
    ).toMatchObject({
      input: {
        retrieval: {
          status: 'partial',
          observations: expect.arrayContaining([
            {
              source: 'scope',
              status: 'partial',
              reasons: ['directory_limit'],
            },
          ]),
        },
      },
    })
  })
})
