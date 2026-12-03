import { expect } from 'bun:test'
import { createHash } from 'node:crypto'

import { recallContextParams } from '@codebuff/common/tools/params/tool/recall-context'
import { readFilesResultV1Schema } from '@codebuff/common/tools/results/filesystem'
import { getExactContentHash } from '@codebuff/common/util/content-hash'

import type { CapturedRequest, OpenAiFixtureReply } from './fake-llm-server'
import type { PrintModeContextCompaction, PrintModeEvent, PrintModeToolResult } from '@codebuff/common/types/print-mode'
import type { AgentState } from '@codebuff/common/types/session-state'

export const pressureFile = 'diagnostics.txt'
export const pressureContent = 'The amber valve reports a nominal reading.\n'.repeat(3_600)
export const compactionWindow = 84_000

function wireResult(request: CapturedRequest, toolCallId: string) {
  return (request.body.messages as { role: string; tool_call_id?: string; content: string }[])
    .filter(message => message.role === 'tool' && message.tool_call_id === toolCallId)
    .map(message => message.content)
}

export function observePlanCompaction(events: PrintModeEvent[], source: string, before: string) {
  const result = (toolName: string) => {
    const evidence = events.findLast((event): event is PrintModeToolResult =>
      event.type === 'tool_result' && event.toolName === toolName)
    if (!evidence) throw new Error(`Missing native ${toolName} result`)
    return evidence
  }
  const compactions = () => events.filter((event): event is PrintModeContextCompaction =>
    event.type === 'context_compaction' && event.ancestorRunIds?.length === 0)
  let original: { toolCallId: string; text: string; sha256: string } | undefined
  let sourceRunId: string | undefined
  let recalled: PrintModeToolResult | undefined

  function requestRecall(wrongDigest = false): OpenAiFixtureReply {
    if (!original || !sourceRunId) throw new Error('No original read and committed compaction to recall')
    return { tool: 'recall_context', input: {
      toolCallId: original.toolCallId, sourceRunId,
      expectedSha256: wrongDigest ? '0'.repeat(64) : original.sha256,
    } }
  }

  function assertRecall(request: CapturedRequest, wrongDigest = false) {
    const evidence = result('recall_context')
    const [text, ...extra] = wireResult(request, evidence.toolCallId)
    expect(extra).toEqual([])
    if (!text || !original) throw new Error('Missing recall result on the provider wire')
    const [{ value }] = recallContextParams.outputSchema.parse([{ type: 'json', value: JSON.parse(text) }])
    if (wrongDigest) {
      expect(value).toMatchObject({ status: 'corrupt', matches: [] })
      return
    }
    expect(value).toMatchObject({ status: 'ok', matches: [{
      toolCallId: original.toolCallId, toolName: 'read_files', snippet: original.text,
      body: { sha256: original.sha256, utf8Bytes: Buffer.byteLength(original.text) },
      page: { startByte: 0, endByte: Buffer.byteLength(original.text), nextOffset: null },
      provenance: { kind: 'original', sourceRunId, toolCallId: original.toolCallId },
    }] })
    recalled = evidence
  }

  return {
    beforeEditor(request: CapturedRequest, step: number): OpenAiFixtureReply | undefined {
      switch (step) {
        case 2:
          return { tool: 'read_files', input: { paths: [source] } }
        case 3: {
          expect(compactions()).toEqual([])
          const nativeRead = result('read_files')
          const { toolCallId } = nativeRead
          const [text, ...extra] = wireResult(request, toolCallId)
          expect(extra).toEqual([])
          if (!text) throw new Error('Original native read was not on the provider wire')
          expect(readFilesResultV1Schema.parse(JSON.parse(text))).toMatchObject({ status: 'ok', results: [{
            path: source, selector: 'file', status: 'ok', complete: true,
            content: expect.stringContaining(before.trim()),
            editAnchor: { rawBasis: { scope: 'whole', rawHash: getExactContentHash(before) } },
          }] })
          // The provider view replaces cap.v4 capabilities with read:<id>
          // references. The archive retains the native, unprojected result,
          // so its digest and snippet must come from the native event rather
          // than the provider-wire string. Keep this serialization in parity
          // with archiveToolText: JSON strings verbatim, other JSON values
          // stringified, non-JSON parts represented as [media], joined by ' '.
          const nativeText = nativeRead.output.map(part =>
            part.type === 'json'
              ? typeof part.value === 'string'
                ? part.value
                : JSON.stringify(part.value)
              : '[media]',
          ).join(' ')
          original = { toolCallId, text: nativeText, sha256: createHash('sha256').update(nativeText).digest('hex') }
          return { tool: 'read_files', input: { paths: [pressureFile] } }
        }
        case 4: {
          const commits = compactions()
          expect(commits).toMatchObject([{ action: 'semantic_compaction', resolvedContextWindowTokens: compactionWindow }])
          const rewrite = commits[0]!
          expect(rewrite.after.tokens).toBeLessThan(rewrite.before.tokens)
          expect(wireResult(request, original!.toolCallId)).toEqual([])
          sourceRunId = rewrite.runId
          return requestRecall(true)
        }
        case 5:
          assertRecall(request, true)
          return requestRecall()
        case 6:
          assertRecall(request)
          return
      }
    },
    assertBeforeMutation(state: AgentState | undefined, edit: PrintModeToolResult) {
      expect(state?.runId).toBe(sourceRunId)
      const snapshots = state?.compactionArchive?.filter(snapshot => snapshot.action === 'semantic_compaction')
      expect(snapshots).toHaveLength(1)
      expect(snapshots?.[0]?.runId).toBe(sourceRunId)
      const reference = snapshots?.[0]?.provenance?.find(entry => entry.toolCallId === original?.toolCallId)
      expect(reference?.kind).toBe('original')
      expect(reference?.sourceRunId).toBe(sourceRunId)
      expect(reference?.body?.sha256).toBe(original?.sha256)
      const order = [compactions()[0], recalled, edit].map(event => events.indexOf(event!))
      expect(order.every((index, i) => index >= 0 && (i === 0 || index > order[i - 1]!))).toBe(true)
    },
    requestRecall,
    assertRecall,
  }
}
