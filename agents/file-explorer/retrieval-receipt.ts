import type { SecretAgentDefinition } from '../types/secret-agent-definition'

export type PathBasis = 'live' | 'cached' | 'index_verified' | 'legacy'
export type RetrievalStatus =
  | 'complete'
  | 'empty'
  | 'partial'
  | 'stale'
  | 'unavailable'
  | 'cancelled'
  | 'failed'
export type RetrievalSource =
  'index' | 'live' | 'cached' | 'verification' | 'scope' | 'child' | 'legacy'
export type RetrievalObservation = {
  source: RetrievalSource
  status: RetrievalStatus | 'unknown'
  scope?: string
  reasons?: string[]
  snapshotId?: string
}
export type RetrievalFile = { path: string; summary: string; basis: PathBasis }
export type RetrievalReceipt = {
  kind: 'file_retrieval_receipt'
  version: 1
  pathBasis: 'project-relative'
  status: RetrievalStatus
  scope: string[]
  candidateCount: number
  /** Known deduplicated shortlist omissions, not unknown inventory omissions. */
  omittedCount: number
  observations: RetrievalObservation[]
  child?: {
    receiptId?: string
    status?: string
    outcome?: string
    termination?: string
    reason?: string
  }
}

const status = [
  'complete',
  'empty',
  'partial',
  'stale',
  'unavailable',
  'cancelled',
  'failed',
] as const
export const retrievalOutputSchema = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: ['completed', 'partial', 'failed', 'cancelled'],
      description:
        'Agent-result projection for joined callers. See retrieval.status for exact discovery coverage.',
    },
    files: {
      type: 'array',
      maxItems: 8,
      items: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          summary: { type: 'string' },
          basis: {
            type: 'string',
            enum: ['live', 'cached', 'index_verified', 'legacy'],
          },
        },
        required: ['path', 'summary'],
      },
    },
    retrieval: {
      type: 'object',
      properties: {
        kind: { const: 'file_retrieval_receipt' },
        version: { const: 1 },
        pathBasis: { const: 'project-relative' },
        status: { type: 'string', enum: [...status] },
        scope: { type: 'array', maxItems: 8, items: { type: 'string' } },
        candidateCount: { type: 'integer', minimum: 0 },
        omittedCount: { type: 'integer', minimum: 0 },
        observations: {
          type: 'array',
          maxItems: 16,
          items: {
            type: 'object',
            properties: {
              source: {
                type: 'string',
                enum: [
                  'index',
                  'live',
                  'cached',
                  'verification',
                  'scope',
                  'child',
                  'legacy',
                ],
              },
              status: { type: 'string', enum: [...status, 'unknown'] },
              scope: { type: 'string' },
              snapshotId: { type: 'string' },
              reasons: { type: 'array', items: { type: 'string' } },
            },
            required: ['source', 'status'],
          },
        },
        child: {
          type: 'object',
          properties: {
            receiptId: { type: 'string' },
            status: { type: 'string' },
            outcome: { type: 'string' },
            termination: { type: 'string' },
            reason: { type: 'string' },
          },
        },
      },
      required: [
        'kind',
        'version',
        'pathBasis',
        'status',
        'scope',
        'candidateCount',
        'omittedCount',
        'observations',
      ],
    },
  },
  // Keep the existing picker projection valid for downlevel custom producers.
  required: ['files'],
} satisfies SecretAgentDefinition['outputSchema']
