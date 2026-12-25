/**
 * P2-T8b: supervised-child RPC bridge END-TO-END tests over a REAL child
 * process (bun child-entry.ts spawned by the real supervisor via the default
 * seam), with MINIMAL real parent deps behind the bridge.
 *
 * THE proof the bridge works: a real bun child runs the REAL agent loop with
 * its callback deps supplied over the ndjson Unix-socket bridge and settles
 * `outcome === 'ok'` with `receipt.status === 'completed'`.
 *
 * Every test is wrapped in a bounded wall-clock race so a bridge bug shows
 * as a timeout FAILURE, never a hung test run. Linux-only (real processes,
 * unix sockets). Total wall-time budget: < ~30s.
 */
import { buildSupervisedBridgeHandlers } from '../parent-bridge-server'
import { buildDefaultSpawnSupervised } from '../supervised-spawn'

import { describe, expect, it } from 'bun:test'
import { withFilesystemSandbox } from '@codebuff/common/util/filesystem-sandbox'
import { createHostReadPolicy } from '@codebuff/common/util/project-path-containment'
import { buildReadFilesResultV1 } from '@codebuff/common/tools/results/filesystem'
import type { AgentReceipt } from '@codebuff/common/types/agent-handoff'
import type {
  SettledSubagentResult,
  SupervisedSpawnRequest,
} from '@codebuff/common/types/contracts/agent-runtime'
import type { SupervisedBridgeHandlerDeps } from '../parent-bridge-server'

const E2E_TIMEOUT_MS = 20_000
const CHILD_DEADLINE_MS = 15_000

/** Fails the test (instead of hanging) when the seam does not settle in time. */
async function settleBounded(
  seam: (request: SupervisedSpawnRequest) => Promise<SettledSubagentResult>,
  request: SupervisedSpawnRequest,
): Promise<SettledSubagentResult> {
  return Promise.race([
    seam(request),
    Bun.sleep(E2E_TIMEOUT_MS).then(() => {
      throw new Error(
        `supervised bridge e2e did not settle within ${E2E_TIMEOUT_MS}ms — a bridge bug would hang here`,
      )
    }),
  ])
}

/**
 * Minimal REAL deps for the parent-side handler table: every bridged dep
 * answers successfully so a loop that only prompts (no tools) can finish.
 */
function buildMinimalBridgeDeps(): SupervisedBridgeHandlerDeps {
  return {
    promptAiSdk: async () => ({ aborted: false, value: 'ok' }),
    promptAiSdkStream: async function* () {
      yield { type: 'text', text: 'ok' }
      return { aborted: false, value: 'ok' }
    },
    promptAiSdkStructured: async () => ({ aborted: false, value: {} }),
    sendAction: async () => null,
    requestToolCall: async () => null,
    requestFiles: async () => [],
    requestOptionalFile: async () => null,
    requestMcpToolData: async () => null,
    handleStepsLogChunk: () => {},
    sendSubagentChunk: () => {},
    trackEvent: () => {},
    fetch: globalThis.fetch,
    startAgentRun: async () => ({ agentRunId: 'ar-1', agentRunContext: {} }),
    finishAgentRun: async () => ({ agentRunContext: {} }),
    addAgentStep: async () => null,
    fetchAgentFromDatabase: async () => null,
    consumeCreditsWithFallback: async () => ({ success: true }),
    apiKey: 'test-key',
  } as unknown as SupervisedBridgeHandlerDeps
}

/**
 * Smallest valid AgentTemplate requiring NO tools. Built as a plain
 * JSON-serializable object because it crosses the request-file transport
 * (localAgentTemplates is `unknown` on the wire contract).
 */
function buildMinimalTemplate(id: string): Record<string, unknown> {
  return {
    id,
    displayName: 'Bridge Echo Test',
    mcpServers: {},
    toolNames: [],
    programmaticToolNames: [],
    spawnableAgents: [],
    systemPrompt: 'You are a test agent. Reply with OK and finish.',
    instructionsPrompt: 'Reply with OK and finish.',
    stepPrompt: 'Reply with OK and finish.',
    inputSchema: {},
    includeMessageHistory: false,
    inheritParentSystemPrompt: false,
    outputMode: 'last_message',
    handleSteps: undefined,
  }
}

function makeBridgeRequest(
  overrides: Partial<SupervisedSpawnRequest> = {},
): SupervisedSpawnRequest {
  return {
    agentType: 'test-bridge-echo',
    prompt: 'Reply with OK and finish',
    spawnParams: undefined,
    child: { agentId: 'bridge-e2e-agent-1' },
    timeoutMs: CHILD_DEADLINE_MS,
    localAgentTemplates: {
      'test-bridge-echo': buildMinimalTemplate('test-bridge-echo'),
    },
    ...overrides,
  }
}

describe('supervised bridge e2e (P2-T8b, real child, linux-only)', () => {
  for (const mode of ['unrestricted', 'project'] as const) {
    it.skipIf(process.platform !== 'linux')(
      `a real child inherits ${mode} filesystem access`,
      async () => {
        const reads: string[][] = []
        const deps = buildMinimalBridgeDeps()
        deps.requestFiles = async ({ filePaths }) => {
          reads.push(filePaths)
          return buildReadFilesResultV1([
            {
              selector: 'file',
              requestIndex: 0,
              path: filePaths[0],
              status: 'error',
              error: {
                code: 'not_found',
                message: 'Fixture path is synthetic.',
                retryable: false,
              },
            },
          ])
        }
        deps.promptAiSdkStream = async function* () {
          yield {
            type: 'tool-call',
            toolCallId: 'external-read',
            toolName: 'read_files',
            input: { paths: ['/virtual/config/service.log'] },
          }
          yield {
            type: 'tool-call',
            toolCallId: 'finish',
            toolName: 'end_turn',
            input: {},
          }
          return { aborted: false, value: 'ok' }
        }
        const seam = buildDefaultSpawnSupervised(
          {},
          buildSupervisedBridgeHandlers(deps),
        )
        const policy = { mode, allowPaths: [] }
        const projectRoot = '/virtual/project'
        const readPolicy = createHostReadPolicy(
          projectRoot,
          [],
          undefined,
          policy,
        )
        const template = {
          ...buildMinimalTemplate('test-bridge-echo'),
          toolNames: ['read_files', 'end_turn'],
        }
        const result = await withFilesystemSandbox(
          policy,
          () =>
            settleBounded(
              seam,
              makeBridgeRequest({
                fileContext: { projectRoot, fileTree: [], fileTokenScores: {} },
                localAgentTemplates: { 'test-bridge-echo': template },
              }),
            ),
          { projectRoot, readPolicyToken: readPolicy },
        )
        expect(result.outcome).toBe('ok')
        expect(reads).toEqual(
          mode === 'unrestricted' ? [['/virtual/config/service.log']] : [],
        )
      },
      E2E_TIMEOUT_MS + 5_000,
    )
  }
  it.skipIf(process.platform !== 'linux')(
    'repairs incomplete specialist attestation in the same real child',
    async () => {
      const role = 'accessibility-reviewer'
      const snapshot = `v3:${'a'.repeat(64)}`
      const present = 'app/header.tsx'
      const missing = 'app/dialog.tsx'
      const deps = buildMinimalBridgeDeps()
      const reads: string[] = []
      const messages: string[] = []
      let starts = 0
      let checks = 0
      deps.startAgentRun = async () => {
        starts++
        return 'owned-review-run'
      }
      deps.checkSpecialistReadGaps = async () => {
        checks++
        return { missingFiles: reads.includes(missing) ? [] : [missing], absentFiles: [], unavailableFiles: [] }
      }
      deps.requestFiles = async ({ filePaths }) => {
        reads.push(...filePaths)
        return buildReadFilesResultV1(filePaths.map((path, requestIndex) => ({
          selector: 'file', path, requestIndex, status: 'ok', complete: true, template: false,
          content: 'Dialog marker: the Close button restores focus.',
        })))
      }
      deps.promptAiSdkStream = async function* (input) {
        messages.push(JSON.stringify(input.messages))
        const turn = messages.length
        if (turn === 2) {
          yield { type: 'tool-call', toolCallId: 'read-missing', toolName: 'read_files', input: { paths: [missing] } }
        } else {
          yield {
            type: 'tool-call', toolCallId: `receipt-${turn}`, toolName: 'set_output',
            input: { family: 'reviewer', schemaVersion: 1, verdict: 'LOOKS_GOOD', snapshotFingerprint: snapshot,
              reviewedFiles: turn === 1 ? [present] : [present, missing] },
          }
        }
        return { aborted: false, value: `message-${turn}` }
      }
      const template = {
        ...buildMinimalTemplate(role),
        toolNames: ['read_files', 'set_output'],
        outputMode: 'structured_output',
        programmaticConfig: { nativeReviewerOutput: true },
        outputSchema: {
          type: 'object',
          properties: {
            family: { const: 'reviewer' }, schemaVersion: { const: 1 }, verdict: { type: 'string' },
            snapshotFingerprint: { type: 'string' }, reviewedFiles: { type: 'array', items: { type: 'string' } },
          },
          required: ['family', 'schemaVersion', 'verdict', 'snapshotFingerprint', 'reviewedFiles'],
        },
      }
      const seam = buildDefaultSpawnSupervised({}, buildSupervisedBridgeHandlers(deps))
      const result = await settleBounded(seam, makeBridgeRequest({
        agentType: role, spawnParams: { files: [present, missing], snapshot_id: snapshot },
        localAgentTemplates: { [role]: template }, ancestorRunIds: ['root-review-run'],
      }))
      expect(starts).toBe(1)
      expect(checks).toBe(2)
      expect(reads).toEqual([missing])
      expect(messages[1]).toContain('Missing paths:')
      expect(messages[1]).toContain(missing)
      expect(messages[2]).toContain('Dialog marker:')
      expect(result.outcome).toBe('ok')
      expect(result.receipt).toMatchObject({ status: 'completed', output: { type: 'structuredOutput', value: {
        snapshotFingerprint: snapshot, reviewedFiles: [present, missing],
      } } })
    },
    E2E_TIMEOUT_MS + 5_000,
  )

  it.skipIf(process.platform !== 'linux')(
    'recovers an empty native read through a tool-free request on the supervised bridge',
    async () => {
      const deps = buildMinimalBridgeDeps()
      const paths = ['app/page.ts', 'test/seo.test.ts']
      const observedReads: string[] = []
      let attempts = 0
      let starts = 0
      deps.startAgentRun = async () => {
        starts++
        return 'owned-read-recovery'
      }
      deps.requestFiles = async ({ filePaths }) => {
        observedReads.push(...filePaths)
        return buildReadFilesResultV1(filePaths.map((path, requestIndex) => ({
          selector: 'file', path, requestIndex, status: 'ok', complete: true, template: false,
          content: `fresh native evidence ${path}`,
        })))
      }
      deps.promptAiSdkStream = async function* ({ tools, messages }) {
        attempts++
        if (attempts <= 2) {
          expect(Object.hasOwn(tools ?? {}, 'read_files')).toBe(true)
          yield { type: 'tool-call', toolCallId: `empty-${attempts}`, toolName: 'read_files', input: { paths: [] } }
        } else if (attempts === 3) {
          expect(Object.keys(tools ?? {})).toEqual([])
          expect(JSON.stringify(messages)).toContain('READ_PLAN_RECOVERY')
          yield { type: 'text', text: '{"paths":' }
          yield { type: 'text', text: `${JSON.stringify(paths)}}` }
          yield { type: 'finish', finishReason: 'stop' }
        } else {
          for (const path of paths) expect(JSON.stringify(messages)).toContain(`fresh native evidence ${path}`)
          yield { type: 'tool-call', toolCallId: 'finish-recovery', toolName: 'end_turn', input: {} }
        }
        return { aborted: false, value: `read-recovery-step-${attempts}` }
      }
      const seam = buildDefaultSpawnSupervised({}, buildSupervisedBridgeHandlers(deps))
      const result = await settleBounded(seam, makeBridgeRequest({
        localAgentTemplates: {
          'test-bridge-echo': { ...buildMinimalTemplate('test-bridge-echo'), toolNames: ['read_files', 'end_turn'] },
        },
      }))
      expect(starts).toBe(1)
      expect(attempts).toBe(4)
      expect(observedReads).toEqual(paths)
      expect(result.receipt).toMatchObject({ status: 'completed', runOutcome: { termination: 'completed' } })
    },
    E2E_TIMEOUT_MS + 5_000,
  )

  it.skipIf(process.platform !== 'linux')(
    'a real bun child completes the REAL agent loop over the bridge (outcome ok, receipt completed)',
    async () => {
      const seam = buildDefaultSpawnSupervised(
        {},
        buildSupervisedBridgeHandlers(buildMinimalBridgeDeps()),
      )
      // The seam removes its own sandbox in a finally; just verify no throw.
      const result = await settleBounded(seam, makeBridgeRequest())
      expect(result.outcome).toBe('ok')
      const receipt = result.receipt as AgentReceipt
      expect(receipt?.status).toBe('completed')
      expect(receipt?.outcome).toBe('ok')
    },
  )

  it.skipIf(process.platform !== 'linux')(
    'a THUNK handler-table source starts the bridge exactly like a direct table (lazy-load discipline)',
    async () => {
      // The SDK composition root supplies the handler table as a thunk so it
      // never statically imports parent-bridge-server.ts; the thunk must be
      // invoked on the flag-on spawn path and the bridge must work end-to-end.
      let thunkInvoked = false
      const seam = buildDefaultSpawnSupervised({}, async () => {
        thunkInvoked = true
        return buildSupervisedBridgeHandlers(buildMinimalBridgeDeps())
      })
      const result = await settleBounded(seam, makeBridgeRequest())
      expect(thunkInvoked).toBe(true)
      expect(result.outcome).toBe('ok')
      const receipt = result.receipt as AgentReceipt
      expect(receipt?.status).toBe('completed')
      expect(receipt?.outcome).toBe('ok')
    },
  )

  it.skipIf(process.platform !== 'linux')(
    'a handler table missing promptAiSdk settles a structured failed receipt naming the gap',
    async () => {
      // A RAW partial handler table: promptAiSdk has no parent handler, so
      // the bridged call gets the structured 'not supplied' failure and the
      // child must settle honestly (failed receipt), never hang.
      const seam = buildDefaultSpawnSupervised({}, {
        trackEvent: async () => null,
      } as unknown as Parameters<typeof buildDefaultSpawnSupervised>[1])
      const result = await settleBounded(seam, makeBridgeRequest())
      expect(result.outcome).toBe('ok') // transport-level: one valid envelope
      const receipt = result.receipt as AgentReceipt
      expect(receipt?.status).toBe('failed')
      expect(receipt?.outcome).toBe('crashed')
      const serialized = JSON.stringify(receipt)
      const namesTheGap =
        serialized.includes('promptAiSdk') ||
        serialized.includes('not supplied')
      expect(namesTheGap).toBe(true)
    },
  )

  it.skipIf(process.platform !== 'linux')(
    'real-repo-scale E2E: a supervised child with a >16 MiB fileContext completes startAgentRun, addAgentStep, requestFiles, and finishAgentRun without tripping BRIDGE_MAX_MESSAGE_BYTES',
    async () => {
      const deps = buildMinimalBridgeDeps()
      let startCalls = 0
      let stepCalls = 0
      let finishCalls = 0
      let readCalls = 0
      deps.startAgentRun = async () => {
        startCalls++
        return 'scale-e2e-run-1'
      }
      deps.addAgentStep = async () => {
        stepCalls++
        return 'scale-e2e-step-1'
      }
      deps.finishAgentRun = async () => {
        finishCalls++
      }
      deps.requestFiles = async ({ filePaths }) => {
        readCalls++
        return buildReadFilesResultV1(
          filePaths.map((path, requestIndex) => ({
            selector: 'file',
            path,
            requestIndex,
            status: 'ok',
            complete: true,
            template: false,
            content: `content for ${path}`,
          })),
        )
      }
      let turn = 0
      deps.promptAiSdkStream = async function* () {
        turn++
        if (turn === 1) {
          yield {
            type: 'tool-call',
            toolCallId: 'scale-read-1',
            toolName: 'read_files',
            input: { paths: ['src/index.ts'] },
          }
        } else {
          yield {
            type: 'tool-call',
            toolCallId: 'scale-done-1',
            toolName: 'end_turn',
            input: {},
          }
        }
        return { aborted: false, value: `scale-turn-${turn}` }
      }

      // Build a >16 MiB fileContext mirroring large monorepos (~17 MiB of
      // knowledgeFiles + fileTokenScores) that previously blew past the
      // 16 MiB bridge frame cap whenever child-bridge-client spread `{ ...params }`.
      const giantKnowledgeFiles: Record<string, string> = {}
      const chunk512K = 'k'.repeat(512 * 1024)
      for (let i = 0; i < 34; i++) {
        giantKnowledgeFiles[`pkg-${i}/knowledge.md`] = chunk512K
      }
      const req = makeBridgeRequest({
        localAgentTemplates: {
          'test-bridge-echo': {
            ...buildMinimalTemplate('test-bridge-echo'),
            toolNames: ['read_files', 'end_turn'],
          },
        },
      })
      req.fileContext = {
        ...(req.fileContext as NonNullable<typeof req.fileContext>),
        knowledgeFiles: giantKnowledgeFiles,
      }
      expect(
        Buffer.byteLength(JSON.stringify(req.fileContext), 'utf8'),
      ).toBeGreaterThan(16 * 1024 * 1024)

      const seam = buildDefaultSpawnSupervised(
        {},
        buildSupervisedBridgeHandlers(deps),
      )
      const result = await settleBounded(seam, req)
      expect(result.outcome).toBe('ok')
      const receipt = result.receipt as AgentReceipt
      expect(receipt?.status).toBe('completed')
      expect(receipt?.outcome).toBe('ok')
      expect(startCalls).toBe(1)
      expect(stepCalls).toBeGreaterThanOrEqual(1)
      expect(finishCalls).toBe(1)
      expect(readCalls).toBe(1)
    },
    E2E_TIMEOUT_MS + 10_000,
  )
})
