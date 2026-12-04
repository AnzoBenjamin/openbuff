import { expect, test } from 'bun:test'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { recallContextParams } from '@codebuff/common/tools/params/tool/recall-context'
import {
  fileMutationResultV1Schema,
  getConfirmedAppliedActionsV1,
  readFilesResultV1Schema,
} from '@codebuff/common/tools/results/filesystem'
import {
  decodeReadCapabilityToken,
  getExactContentHash,
} from '@codebuff/common/util/content-hash'
import { createHash } from 'node:crypto'

import contextPruner from '../../../agents/context-pruner'
import { WorkspaceMutationBroker } from '../services/workspace-mutation-broker'
import {
  fixtureTool,
  wireToolValues,
  withOfflineSdkRepo,
} from './fixtures/offline-sdk-repo'

import type { PrintModeContextCompaction } from '@codebuff/common/types/print-mode'
import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'

const source = 'fixture.ts'
const diagnostics = 'diagnostics.txt'
const before = 'export const value = 1\r\n// unchanged café\n'
// Different raw bytes at the same length and with identical rendered text.
const rewritten = 'export const value = 1\n// unchanged café\r\n'
const replacement = 'export const value = 2'
const finalReply = 'The localized edit is confirmed.'
const root: AgentDefinition = {
  id: 'compaction-edit-fixture',
  displayName: 'Compaction edit authority fixture',
  toolNames: [
    'read_files',
    'recall_context',
    'edit_transaction',
    'spawn_agents',
  ],
  programmaticToolNames: [],
  spawnableAgents: ['context-pruner'],
}

function projectedReadReference(token: string): string {
  return `read:${createHash('sha256').update(token).digest('hex').slice(0, 12)}`
}

function wholeRead(value: unknown, raw: string) {
  const read = readFilesResultV1Schema.parse(value)
  expect(read).toMatchObject({
    status: 'ok',
    results: [
      {
        selector: 'file',
        path: source,
        requestIndex: 0,
        status: 'ok',
        complete: true,
      },
    ],
  })
  const item = read.results[0]
  if (item?.selector !== 'file' || item.status !== 'ok' || !item.editAnchor) {
    throw new Error('Expected an authenticated complete file-read anchor')
  }
  const { readCapability, contentHash } = item.editAnchor
  const wholeBasis = {
    scope: 'whole',
    rawHash: getExactContentHash(raw),
    documentBytes: Buffer.byteLength(raw),
  }
  // A live read_files receipt reaches the provider with a projected `read:`
  // reference, which the runtime only issues for an authenticated in-scope
  // cap.v4 token and expands back on the way in
  // (packages/agent-runtime/src/tools/model-read-references.ts). An archived
  // original returned by recall_context keeps the raw token. Both name the same
  // capability: the reference is derived from the token.
  if (readCapability.startsWith('cap.v4.')) {
    expect(decodeReadCapabilityToken(readCapability)).toMatchObject({
      tokenVersion: 'v4',
      rawBasis: wholeBasis,
    })
    return { readCapability, contentHash, reference: projectedReadReference(readCapability) }
  }
  expect(readCapability).toMatch(/^read:[0-9a-f]{12}$/)
  expect((item.editAnchor as { rawBasis?: unknown }).rawBasis).toMatchObject(wholeBasis)
  return { readCapability, contentHash, reference: readCapability }
}

const rangeEdit = (readCapability: string) =>
  fixtureTool('edit_transaction', {
    edits: [
      {
        type: 'replace_range',
        path: source,
        startLine: 1,
        endLine: 1,
        newContent: replacement,
        readCapability,
      },
    ],
  })

function expectRejected(
  value: unknown,
  errorCode: 'fresh_read_required' | 'stale_capability',
  diagnostic: string,
) {
  const result = fileMutationResultV1Schema.parse(value)
  // Assert the recovery metadata clients see as well as the fail-closed
  // result. A fresh-read rejection must never confer edit authority.
  expect(result).toMatchObject({
    outcome: 'unconfirmed',
    authorityTier: null,
    actions: [],
    freshCapabilities: [],
    errorCode,
    requiresFreshRead: true,
    recovery: { requiresFreshRead: true, paths: [source], tool: 'read_files' },
    errors: [
      {
        code: 'stale_read',
        requiresFreshRead: true,
        recovery: 'read_again',
        message: expect.stringContaining(diagnostic),
      },
    ],
  })
  expect(result.authorityReceipt).toBeUndefined()
  expect(result.receiptId).toBeUndefined()
}

test.each(['unchanged bytes', 'same-length external rewrite'] as const)(
  'recall and edit authority after real compaction: %s',
  async (scenario) => {
    await withOfflineSdkRepo(
      { models: ['root'], contextWindowTokens: 32_000 },
      async ({ cwd, harnessStateDir, events, mutations, requests, run }) => {
        const drift = scenario === 'same-length external rewrite'
        const expectedPreimage = drift ? rewritten : before
        const expectedPostimage = expectedPreimage.replace(
          'export const value = 1',
          replacement,
        )
        const finalStep = drift ? 7 : 5
        const file = path.join(cwd, source)
        writeFileSync(file, before)
        // Fill the real tool history, rather than seeding a synthetic message or
        // reporting a fake token count to the compactor.
        writeFileSync(
          path.join(cwd, diagnostics),
          'The amber valve reports a nominal reading.\n'.repeat(3600),
        )
        expect(Buffer.byteLength(rewritten)).toBe(Buffer.byteLength(before))
        expect(getExactContentHash(rewritten)).not.toBe(
          getExactContentHash(before),
        )
        const originalInode = statSync(file).ino
        let original: ReturnType<typeof wholeRead> | undefined
        let recalledToken: string | undefined
        let recalledReference: string | undefined
        let rewriteStat: ReturnType<typeof statSync> | undefined
        const toolResults = () =>
          events.filter((event) => event.type === 'tool_result')
        const compactions = () =>
          events.filter(
            (event): event is PrintModeContextCompaction =>
              event.type === 'context_compaction' &&
              event.ancestorRunIds?.length === 0,
          )
        const state = await run(
          {
            agent: root,
            agentDefinitions: [contextPruner],
            prompt:
              'Inspect the fixture and diagnostics, then change only the value on the first line.',
            // The pre-compaction original must come from the real rewrite archive,
            // not from the independent continuous transcript retention lane.
            contextPlannerMode: 'legacy',
            agentCoordination: false,
            projectContextMode: 'paths',
            params: { maxContextLength: 18_000 },
          },
          (request, step) => {
            expect(request.body.model).toBe('root')
            const results = toolResults()
            const previousParts = () =>
              wireToolValues(request, results.at(-1)!.toolCallId)
            const previous = () => {
              const values = previousParts()
              expect(values).toHaveLength(1)
              return values[0]
            }
            if (step === finalStep) {
              // A successful mutation can also carry a separate post-edit cap part.
              const [mutation] = previousParts()
              // This is the provider view: capability tokens are projected to
              // `read:` references or hidden (freshCapabilities rows carry no
              // `path`, so their tokens are dropped), so assert the committed
              // facts rather than parsing it as the full native result.
              expect(mutation).toMatchObject({
                kind: 'file_mutation_result',
                outcome: 'applied',
                authorityReceipt: { status: 'committed' },
              })
              expect(readFileSync(file)).toEqual(Buffer.from(expectedPostimage))
              return { text: finalReply }
            }
            switch (step) {
              case 0:
                return fixtureTool('read_files', { paths: [source] })
              case 1:
                expect(compactions()).toEqual([])
                original = wholeRead(previous(), before)
                return fixtureTool('read_files', { paths: [diagnostics] })
              case 2: {
                const rewrites = compactions()
                expect(rewrites).toMatchObject([
                  { action: 'semantic_compaction' },
                ])
                const compact = rewrites[0]!
                expect(compact.runId).toBeString()
                expect(compact.after.tokens).toBeLessThan(compact.before.tokens)
                expect(wireToolValues(request, results[0]!.toolCallId)).toEqual(
                  [],
                )
                // A summary can carry an excerpt. Recover the original, not an
                // anchor copied out of summary prose.
                return fixtureTool('recall_context', {
                  toolCallId: results[0]!.toolCallId,
                  sourceRunId: compact.runId,
                })
              }
              case 3: {
                const [part] = recallContextParams.outputSchema.parse([
                  { type: 'json', value: previous() },
                ])
                const recall = part.value
                if (!('matches' in recall)) throw new Error(recall.errorMessage)
                expect(recall).toMatchObject({
                  status: 'ok',
                  matches: [
                    {
                      toolCallId: results[0]!.toolCallId,
                      toolName: 'read_files',
                      provenance: {
                        kind: 'original',
                        sourceRunId: compactions()[0]!.runId,
                      },
                      page: { startByte: 0, nextOffset: null },
                    },
                  ],
                })
                const recalled = wholeRead(
                  JSON.parse(recall.matches[0]!.snippet),
                  before,
                )
                if (!original) throw new Error('Original read was not observed')
                expect(recalled.reference).toBe(original.reference)
                expect(recalled.contentHash).toBe(original.contentHash)
                recalledToken = recalled.readCapability
                recalledReference = recalled.reference
                // With bytes STILL unchanged, compaction itself must prevent a
                // blind whole overwrite using only the old implicit read authority.
                return fixtureTool('edit_transaction', {
                  edits: [
                    {
                      type: 'write_file',
                      path: source,
                      content: expectedPostimage,
                    },
                  ],
                })
              }
              case 4: {
                expectRejected(
                  previous(),
                  'fresh_read_required',
                  'strict read-before-edit is enabled',
                )
                expect(readFileSync(file)).toEqual(Buffer.from(before))
                expect(statSync(file).ino).toBe(originalInode)
                expect(mutations).toEqual([])
                if (!drift) return rangeEdit(recalledToken!)
                // Rendezvous between model steps; no tool is in flight. External
                // editors do not participate in the SDK's cooperative broker.
                writeFileSync(file, rewritten)
                rewriteStat = statSync(file)
                return rangeEdit(recalledToken!)
              }
              case 5: {
                expectRejected(
                  previous(),
                  'stale_capability',
                  'aborted during preflight at edit 1 of 1',
                )
                expect(readFileSync(file)).toEqual(Buffer.from(rewritten))
                expect(statSync(file)).toMatchObject({
                  ino: rewriteStat!.ino,
                  mtimeMs: rewriteStat!.mtimeMs,
                })
                expect(mutations).toEqual([])
                return fixtureTool('read_files', { paths: [source] })
              }
              case 6: {
                const fresh = wholeRead(previous(), rewritten)
                expect(fresh.contentHash).toBe(original!.contentHash)
                expect(fresh.reference).not.toBe(recalledReference)
                return rangeEdit(fresh.readCapability)
              }
              default:
                throw new Error(`Unexpected inference step ${step}`)
            }
          },
        )

        expect(
          state.runOutcome?.termination,
          JSON.stringify(state.output),
        ).toBe('completed')
        expect(state.output).toMatchObject({
          type: 'lastMessage',
          value: [
            {
              role: 'assistant',
              content: [{ type: 'text', text: finalReply }],
            },
          ],
        })
        expect(requests).toHaveLength(finalStep + 1)
        expect(toolResults().map(({ toolName }) => toolName)).toEqual([
          'read_files',
          'read_files',
          'recall_context',
          'edit_transaction',
          ...(drift ? ['edit_transaction', 'read_files'] : []),
          'edit_transaction',
        ])
        const calls = events.filter((event) => event.type === 'tool_call')
        expect(calls.map(({ toolCallId }) => toolCallId)).toEqual(
          toolResults().map(({ toolCallId }) => toolCallId),
        )
        expect(compactions()).toMatchObject([
          {
            action: 'semantic_compaction',
            runId: state.sessionState?.mainAgentState.runId,
          },
        ])
        const snapshots =
          state.sessionState?.mainAgentState.compactionArchive?.filter(
            (snapshot) => snapshot.action === 'semantic_compaction',
          )
        expect(snapshots).toMatchObject([
          {
            provenance: expect.arrayContaining([
              expect.objectContaining({
                kind: 'original',
                toolCallId: toolResults()[0]!.toolCallId,
              }),
            ]),
          },
        ])
        const edit = toolResults().at(-1)!
        const output = edit.output[0]
        const applied = fileMutationResultV1Schema.parse(
          output?.type === 'json' ? output.value : undefined,
        )
        const receiptId = applied.receiptId
        expect(receiptId).toBeString()
        const beforeHash = getExactContentHash(expectedPreimage)
        const afterHash = getExactContentHash(expectedPostimage)
        const action = { action: 'update', path: source, beforeHash, afterHash }
        expect(applied).toMatchObject({
          outcome: 'applied',
          authorityTier: 'conditional_commit',
          receiptId,
          errors: [],
          actions: [
            { ...action, outcome: 'applied', afterContent: expectedPostimage },
          ],
          authorityReceipt: {
            status: 'committed',
            callId: edit.toolCallId,
            operationId: applied.operationId,
            receiptId,
            actions: [
              {
                ...action,
                actionId: applied.actions[0]!.actionId,
                status: 'committed',
              },
            ],
            finalHashes: { [source]: afterHash },
          },
        })
        expect(getConfirmedAppliedActionsV1(applied)).toHaveLength(1)
        expect(mutations).toMatchObject([
          {
            toolName: 'edit_transaction',
            callId: edit.toolCallId,
            operationId: applied.operationId,
            receiptId,
            workspaceRevision: applied.workspaceRevision,
            workspaceSnapshotId: applied.workspaceSnapshotId,
            actions: [action],
          },
        ])
        expect(edit.actionOutcome).toMatchObject({
          outcome: 'succeeded',
          effect: {
            status: 'confirmed',
            receiptIds: [receiptId],
            confirmedPaths: [source],
          },
        })
        const broker = await WorkspaceMutationBroker.create({
          cwd,
          stateDir: harnessStateDir,
        })
        // Exclude only the SDK's end-of-turn task memory lease; no other
        // project mutation, including a rejected CAS attempt, can be hidden here.
        const receipts = (await broker.listReceipts()).filter(
          ({ path }) => path !== '.openbuff/memory/task-memory.json.lock',
        )
        expect(receipts).toMatchObject([
          {
            authorityKind: 'cooperative_cas',
            action: 'commit',
            state: 'committed',
            path: source,
            expectedHash: beforeHash,
            beforeHash,
            afterHash,
          },
        ])
        expect(readFileSync(file)).toEqual(Buffer.from(expectedPostimage))
      },
    )
  },
  35_000,
)
