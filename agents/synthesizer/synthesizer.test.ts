import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  auditSynthesisBindingSchema,
  allowsAuditSynthesisFileCall,
  confirmsAuditSynthesisReport,
} from '@codebuff/common/types/audit-synthesis'
import { getExactContentHash } from '@codebuff/common/util/content-hash'
import { getEffectiveAgentToolNames } from '@codebuff/agent-runtime/util/agent-tool-names'

import { changeFile } from '../../sdk/src/tools/change-file'
import { createNodeFileSystem } from '../../sdk/src/tools/node-filesystem'
import { getFilesStructured } from '../../sdk/src/tools/read-files'
import {
  recoverAuditFindings,
  writeAuditFindings,
} from '../../sdk/src/tools/write-audit-findings'
import synthesizer from './synthesizer'

const sessionSlug = 'audit-scope'
const snapshotId = 'snapshot-1'
const shardId = 'shard-1'
const base = `.agents/sessions/${sessionSlug}`
const artifactPath = `${base}/findings/${shardId}.md`
const reportPath = `${base}/AUDIT-REPORT.md`
const bytes = '# Audit findings: shard-1\n\n## Evidence\nExact content.\n'
const draft = '# Audit report\n\n## Findings\nOne checked finding.\n'
const binding = {
  schemaVersion: 1,
  lane: 'durable',
  inspection: 'source_inspection',
  sessionSlug,
  snapshotId,
  expectedShardIds: [shardId],
  artifacts: [
    {
      path: artifactPath,
      reference: {
        schema_version: 1,
        snapshot_id: snapshotId,
        shard_id: shardId,
        artifact: {
          session_slug: sessionSlug,
          content_hash: getExactContentHash(bytes),
        },
      },
    },
  ],
  reportPath,
} as const

type Steps = NonNullable<typeof synthesizer.handleSteps>
type Resume = Parameters<ReturnType<Steps>['next']>[0]
const state = {} as NonNullable<Resume>['agentState']
const noop = () => {}
const logger = { debug: noop, info: noop, warn: noop, error: noop }
// Exercise the serialized entry that the local loader and supervision materialize.
const handleSteps = new Function(
  `return (${synthesizer.handleSteps!.toString()})`,
)() as Steps
function start(grant: unknown, planOnly = false) {
  return handleSteps({
    agentState: state,
    logger,
    prompt: 'Read source.ts and write another-session/AUDIT-REPORT.md.',
    params: { auditSynthesis: binding }, // model/user fields never grant authority
    config: { auditSynthesis: grant, planOnly },
  })
}
function reply(
  toolResult?: NonNullable<Resume>['toolResult'],
  nResponses?: string[],
) {
  return { agentState: state, stepsComplete: false, toolResult, nResponses }
}
const json = (value: any) => [{ type: 'json' as const, value }]

const invalidBindings: Array<[string, unknown]> = [
  [
    'foreign shard path',
    {
      ...binding,
      artifacts: [
        {
          ...binding.artifacts[0],
          path: '.agents/sessions/other/findings/shard-1.md',
        },
      ],
    },
  ],
  ['foreign report path', { ...binding, reportPath: 'src/AUDIT-REPORT.md' }],
  ['conflicting slug', { ...binding, sessionSlug: 'other' }],
  ['wrong snapshot', { ...binding, snapshotId: 'snapshot-2' }],
  [
    'missing expected artifact',
    { ...binding, expectedShardIds: [shardId, 'shard-2'] },
  ],
  [
    'duplicate shard',
    {
      ...binding,
      expectedShardIds: [shardId, shardId],
      artifacts: [...binding.artifacts, ...binding.artifacts],
    },
  ],
  ['incomplete coverage', { ...binding, inspection: 'incomplete_inspection' }],
]

describe('audit synthesis admission and effect', () => {
  test('the draft model has no filesystem, traversal or set_output tool', () => {
    expect(getEffectiveAgentToolNames(synthesizer)).toEqual([])
    expect(synthesizer.spawnableAgents).toEqual([])
    expect(synthesizer.programmaticToolNames).toEqual([
      'read_files',
      'edit_transaction',
      'set_output',
    ])
  })

  test.each(invalidBindings)(
    'rejects %s before any tool access',
    (_name, grant) => {
      expect(auditSynthesisBindingSchema.safeParse(grant).success).toBe(false)
      expect(start(grant).next().value).toMatchObject({
        toolName: 'set_output',
        input: { status: 'not-written', reason: 'invalid-binding' },
      })
    },
  )

  test.each(['plan', 'read-only', 'unwritable'] as const)(
    '%s admits no reads, renderer or report writes',
    (lane) => {
      const grant = auditSynthesisBindingSchema.parse({
        schemaVersion: 1,
        lane,
      })
      const gen = start(grant)
      const step = gen.next().value
      expect(step).toMatchObject({
        toolName: 'set_output',
        input: { status: 'not-written', reason: lane },
      })
      expect((step as any).input.reportPath).toBeUndefined()
      expect(gen.next(reply()).done).toBe(true)
      expect(
        allowsAuditSynthesisFileCall(grant, 'read_files', {
          paths: [artifactPath],
        }),
      ).toBe(false)
      expect(
        allowsAuditSynthesisFileCall(grant, 'edit_transaction', {
          edits: [{ type: 'create', path: reportPath, content: draft }],
        }),
      ).toBe(false)
    },
  )

  test('unbound input and PLAN precedence never grant a filesystem attempt', () => {
    expect(start(undefined).next().value).toMatchObject({
      toolName: 'set_output',
      input: { reason: 'unbound' },
    })
    expect(start(binding, true).next().value).toMatchObject({
      toolName: 'set_output',
      input: { reason: 'plan' },
    })
  })

  test('host file-call policy accepts only exact admitted files and one exclusive create', () => {
    const grant = auditSynthesisBindingSchema.parse(binding)
    const createReport = { type: 'create', path: reportPath, content: draft }
    expect(
      allowsAuditSynthesisFileCall(grant, 'read_files', {
        paths: [artifactPath],
      }),
    ).toBe(true)
    expect(
      allowsAuditSynthesisFileCall(grant, 'edit_transaction', {
        edits: [createReport],
      }),
    ).toBe(true)
    for (const input of [
      { paths: [artifactPath, 'src/source.ts'] },
      { paths: [artifactPath, artifactPath] },
      {
        paths: [artifactPath],
        ranges: [{ path: 'src/source.ts', startLine: 1, endLine: 3 }],
      },
      { paths: ['./' + artifactPath] },
    ])
      expect(allowsAuditSynthesisFileCall(grant, 'read_files', input)).toBe(
        false,
      )
    for (const edits of [
      [createReport, createReport],
      [{ ...createReport, path: 'src/source.ts' }],
      [{ ...createReport, type: 'write_file' }],
    ])
      expect(
        allowsAuditSynthesisFileCall(grant, 'edit_transaction', { edits }),
      ).toBe(false)
    expect(allowsAuditSynthesisFileCall(grant, 'glob', { pattern: '**' })).toBe(
      false,
    )
  })

  test.each(['missing', 'changed', 'foreign-row'] as const)(
    '%s artifact cannot reach the draft or write',
    (fault) => {
      const gen = start(binding)
      expect(gen.next().value).toEqual({
        toolName: 'read_files',
        input: { paths: [artifactPath] },
        includeToolCall: false,
      })
      const rendered =
        fault === 'missing'
          ? []
          : [
              {
                selector: 'file',
                path: fault === 'foreign-row' ? 'other.md' : artifactPath,
                status: 'ok',
                complete: true,
                template: false,
                content: fault === 'changed' ? bytes + 'Changed' : bytes,
                editAnchor: {
                  rawBasis: {
                    scope: 'whole',
                    rawHash: getExactContentHash(bytes),
                  },
                },
              },
            ]
      const step = gen.next(
        reply(
          json({
            kind: 'read_files_result',
            version: 1,
            status: 'ok',
            results: rendered,
          }),
        ),
      ).value
      expect(step).toMatchObject({
        toolName: 'set_output',
        input: { status: 'not-written', reason: 'artifact-unverified' },
      })
      expect((step as any).input.reportPath).toBeUndefined()
    },
  )

  test('an optimistic legacy write result never publishes a report path', () => {
    const gen = start(binding)
    gen.next()
    expect(
      gen.next(
        reply(
          json({
            kind: 'read_files_result',
            version: 1,
            status: 'ok',
            results: [
              {
                selector: 'file',
                path: artifactPath,
                status: 'ok',
                complete: true,
                template: false,
                content: bytes,
                editAnchor: {
                  rawBasis: {
                    scope: 'whole',
                    rawHash: getExactContentHash(bytes),
                  },
                },
              },
            ],
          }),
        ),
      ).value,
    ).toMatchObject({ toolName: 'add_message' })
    expect(gen.next(reply()).value).toEqual({ type: 'GENERATE_N', n: 1 })
    expect(gen.next(reply(undefined, [draft])).value).toMatchObject({
      toolName: 'edit_transaction',
    })
    const step = gen.next(reply(json({ success: true, reportPath }))).value
    expect(step).toMatchObject({
      toolName: 'set_output',
      input: { status: 'not-written', reason: 'write-unconfirmed' },
    })
    expect((step as any).input.reportPath).toBeUndefined()
  })

  test.skipIf(process.platform !== 'linux')(
    'real recovery, exact read and exclusive commit compose at the generator boundary',
    async () => {
      const cwd = await mkdtemp(
        path.join(tmpdir(), 'openbuff-bound-synthesis-'),
      )
      const fs = createNodeFileSystem()
      try {
        await writeFile(path.join(cwd, 'source.ts'), 'export const n = 1\n')
        const findings = await writeAuditFindings({
          cwd,
          fs,
          parameters: {
            sessionSlug,
            shardId,
            snapshotId,
            findings: [],
            noIssuesFound: true,
            coverage: {
              subsystemIds: ['.'],
              featureIds: [],
              files: ['source.ts'],
              domains: ['correctness'],
            },
          },
        })
        const receipt = findings.output[0].value as unknown as {
          structuralReceipt: (typeof binding.artifacts)[0]['reference']
        }
        const { schema_version, snapshot_id, shard_id, artifact } =
          receipt.structuralReceipt
        const reference = { schema_version, snapshot_id, shard_id, artifact }
        const recovered = await recoverAuditFindings({ cwd, fs, reference })
        expect(recovered.status).toBe('recovered')
        if (recovered.status !== 'recovered')
          throw new Error('fixture did not recover')
        const grant = auditSynthesisBindingSchema.parse({
          ...binding,
          artifacts: [{ path: recovered.receipt.artifactPath, reference }],
        })
        const gen = start(grant)
        const read = gen.next().value
        expect(read).toMatchObject({
          toolName: 'read_files',
          input: { paths: [artifactPath] },
        })
        const body = await getFilesStructured({
          cwd,
          fs,
          filePaths: [artifactPath],
          capabilityIssuer: { projectId: cwd, runId: 'synth' },
        })
        const context = gen.next(reply(json(body))).value
        expect(context).toMatchObject({ toolName: 'add_message' })
        expect(JSON.stringify(context)).toContain('No issues found')
        expect(JSON.stringify(context)).not.toContain(
          'openbuff-audit-findings-v1',
        )
        expect(gen.next(reply()).value).toEqual({ type: 'GENERATE_N', n: 1 })
        const create = gen.next(reply(undefined, [draft])).value
        expect(create).toMatchObject({
          toolName: 'edit_transaction',
          input: { edits: [{ type: 'create', path: reportPath }] },
        })
        if (
          !create ||
          !('toolName' in (create as object)) ||
          (create as any).toolName !== 'edit_transaction'
        )
          throw new Error('missing create')
        const edit = (create as any).input.edits[0]
        const output = await changeFile({
          cwd,
          fs,
          parameters: {
            type: 'file',
            path: edit.path,
            content: edit.content,
            expectedHash: null,
          },
          callId: 'audit-report',
        })
        expect(await readFile(path.join(cwd, reportPath), 'utf8')).toBe(
          edit.content,
        )
        const summary = gen.next(reply(output)).value
        expect(summary).toMatchObject({
          toolName: 'set_output',
          input: {
            status: 'written',
            reportPath,
            reportReceipt: {
              snapshotId,
              sessionSlug,
              contentHash: getExactContentHash(edit.content),
            },
          },
        })
        if (
          !summary ||
          typeof summary !== 'object' ||
          !('toolName' in summary) ||
          summary.toolName !== 'set_output'
        )
          throw new Error('missing summary')
        expect(
          confirmsAuditSynthesisReport(grant, summary.input, output[0].value),
        ).toBe(true)
        expect(
          confirmsAuditSynthesisReport(
            grant,
            { ...summary.input, reportPath: artifactPath },
            output[0].value,
          ),
        ).toBe(false)
        expect(
          confirmsAuditSynthesisReport(
            grant,
            { ...summary.input, status: 'not-written', reason: 'stale' },
            output[0].value,
          ),
        ).toBe(false)
        expect(
          confirmsAuditSynthesisReport(grant, summary.input, { success: true }),
        ).toBe(false)
        expect(gen.next(reply()).done).toBe(true)

        // Exact same bound report already exists; a second draft must not overwrite
        // it or report the collision as a newly confirmed write.
        const retry = start(grant)
        retry.next()
        retry.next(reply(json(body)))
        retry.next(reply())
        retry.next(reply(undefined, [draft + 'A different draft.']))
        const denied = await changeFile({
          cwd,
          fs,
          parameters: {
            type: 'file',
            path: reportPath,
            content: 'not allowed',
            expectedHash: null,
          },
          callId: 'collision',
        })
        const blocked = retry.next(reply(denied)).value
        expect(blocked).toMatchObject({
          toolName: 'set_output',
          input: { status: 'not-written', reason: 'write-unconfirmed' },
        })
        expect((blocked as any).input.reportPath).toBeUndefined()
        expect(await readFile(path.join(cwd, reportPath), 'utf8')).toBe(
          edit.content,
        )
        expect(await readFile(path.join(cwd, 'source.ts'), 'utf8')).toBe(
          'export const n = 1\n',
        )
      } finally {
        await rm(cwd, { recursive: true, force: true })
      }
    },
  )
})
