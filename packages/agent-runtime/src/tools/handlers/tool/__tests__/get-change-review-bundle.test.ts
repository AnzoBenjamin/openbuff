import { describe, expect, test } from 'bun:test'

import { handleGetChangeReviewBundle } from '../get-change-review-bundle'

describe('handleGetChangeReviewBundle', () => {
  test('proxies comparison scope, page and Git-only options', async () => {
    const input = { max_chars: 12_000, include_status: false, skip_security_scan: true,
      review_paths: ['src/fixture.ts'], expected_head: 'a'.repeat(40), patch_offset: 8_000 }
    const result = await handleGetChangeReviewBundle({
      previousToolCallFinished: Promise.resolve(),
      toolCall: {
        toolName: 'get_change_review_bundle',
        toolCallId: 'review-tool',
        input,
      },
      requestClientToolCall: async (call: unknown) => {
        expect(call).toMatchObject({
          toolName: 'get_change_review_bundle',
          toolCallId: 'review-tool',
          input,
        })
        return [
          {
            type: 'json',
            value: {
              snapshotId: 'snapshot',
              repositoryId: 'repo-id',
              workspaceId: 'workspace-id',
              headCommit: 'head',
              status: '',
              files: [],
              diff: '',
              truncated: false,
              ownership: [],
              validation: [],
              findings: [],
            },
          },
        ] as never
      },
    } as never)
    expect(result.output[0]).toMatchObject({
      type: 'json',
      value: { snapshotId: 'snapshot' },
    })
  })
})
