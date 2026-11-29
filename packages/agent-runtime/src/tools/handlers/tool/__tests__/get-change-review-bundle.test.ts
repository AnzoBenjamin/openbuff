import { describe, expect, test } from 'bun:test'

import { handleGetChangeReviewBundle } from '../get-change-review-bundle'

describe('handleGetChangeReviewBundle', () => {
  test('proxies the requested diff bound and Git-only option', async () => {
    const result = await handleGetChangeReviewBundle({
      previousToolCallFinished: Promise.resolve(),
      toolCall: {
        toolName: 'get_change_review_bundle',
        toolCallId: 'review-tool',
        input: { max_chars: 12_000, skip_security_scan: true },
      },
      requestClientToolCall: async (call: unknown) => {
        expect(call).toMatchObject({
          toolName: 'get_change_review_bundle',
          toolCallId: 'review-tool',
          input: { max_chars: 12_000, skip_security_scan: true },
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
