import { expect, test } from 'bun:test'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { fileMutationResultV1Schema } from '@codebuff/common/tools/results/filesystem'
import { getExactContentHash } from '@codebuff/common/util/content-hash'

import { bundledAgents } from '../../../cli/src/agents/bundled-agents.generated'
import { OpenbuffClient } from '../client'
import {
  silentLogger,
  startFakeLlmServer,
  type OpenAiFixtureReply,
} from './fixtures/fake-llm-server'

import type { CapturedRequest } from './fixtures/fake-llm-server'
import {
  compactionWindow,
  observePlanCompaction,
  pressureContent,
  pressureFile,
} from './fixtures/shipped-base2-plan-compaction'

import type {
  PrintModeEvent,
  PrintModeSubagentFinish,
  PrintModeSubagentStart,
  PrintModeToolResult,
} from '@codebuff/common/types/print-mode'

const candidateEntry = process.env.OPENBUFF_PACKED_LIFECYCLE_ENTRY
const TestedClient: typeof OpenbuffClient = candidateEntry
  ? (await import(candidateEntry)).OpenbuffClient
  : OpenbuffClient

const source = 'src/fixture.ts'
const testFile = 'src/fixture.test.ts'
const docFile = 'docs/fixture.md'
const docBefore = '# Fixture\n\n`fixture` equals 1.\n'
const docAfter = '# Fixture\n\n`fixture` equals 2.\n'
const before = 'export const fixture = 1\n'
const after = 'export const fixture = 2\n'
const caseName = 'fixture returns the requested value'
const testBytes = [
  "import { test, expect } from 'bun:test'",
  "import { fixture } from './fixture'",
  `test('${caseName}', () => expect(fixture).toBe(2))`,
  '',
].join('\n')
const hookMessage = 'fixture-hook-checked-test-file'
const fixtureTestCommand = 'bun test'
// Configured hooks get a deliberately stripped environment. Do not let the
// shell choose a different Bun from its fallback PATH.
const hookTestRunner = `'${process.execPath.replaceAll("'", "'\"'\"'")}' --no-env-file --no-install test`
const finalText = 'Fixture edit, tests, and independent review complete.'
const testPrompt =
  'Change src/fixture.ts to export fixture = 2 and add tests for that behavior.'
const editorBrief = [
  '## Requirements',
  '- Change the fixture export from 1 to 2.',
  '## Target files',
  `- ${source}`,
  '## Constraints/non-goals',
  '- Do not change any other files or run validation.',
  '## Patterns',
  '- Preserve the exported constant.',
  '## Risks',
  '- Keep the export name and module API unchanged.',
].join('\n')

const tool = (
  name: string,
  input: Record<string, unknown> = {},
): OpenAiFixtureReply => ({ tool: name, input })

function assertNamedBunCase(launches: Array<{ exitCode?: number | null; report?: string }>) {
  expect(launches).toHaveLength(1)
  const { exitCode, report } = launches[0]!
  expect(exitCode).toBe(0)
  const suite = report?.match(/<testsuites [^>]+>/)?.[0]
  for (const attribute of ['tests="1"', 'failures="0"', 'skipped="0"', 'assertions="1"']) {
    expect(suite).toContain(` ${attribute}`)
  }
  const cases = report?.match(/<testcase [^>]+>/g)
  expect(cases).toHaveLength(1)
  for (const attribute of [`file="${testFile}"`, `name="${caseName}"`, 'assertions="1"']) {
    expect(cases?.[0]).toContain(` ${attribute}`)
  }
}

// Exercises the exact serialized definitions installed by the CLI prebuild,
// not a test root/child or a generator driven with fake tool results.
const scenarios = [
  'reviewed-git-delivery',
  'reviewed-git-push',
  'reviewer-paged-baseline',
  'test-writer', 'test-writer-unexecuted', 'test-writer-wrong-case', 'test-writer-no-assertions',
  'coverage-repair', 'doc-writer', 'partial-doc-writer',
  'doc-noop', 'unread-doc-noop', 'blind-review', 'wrong-byte-review', 'paged-review', 'execute-plan', 'execute-plan-with-tests',
  'review-triage-native', 'review-triage-recovery', 'product-reviewer-recovery',
] as const

type FetchHandler = (input: RequestInfo | URL, init: RequestInit | undefined, native: typeof fetch) => Promise<Response>
const loopbackRoutes = new Map<string, FetchHandler>()
let restoreFetch: (() => void) | undefined
function bindLoopbackFetch(endpoint: string, handler: FetchHandler) {
  if (!loopbackRoutes.size) {
    const native = globalThis.fetch
    restoreFetch = () => { globalThis.fetch = native; restoreFetch = undefined }
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input)
      const route = loopbackRoutes.get(url)
      if (!route) throw new Error('Fixture blocked a request outside its owned loopback endpoints')
      return route(input, init, native)
    }, { preconnect() { throw new Error('Fixture forbids preconnect') } })
  }
  loopbackRoutes.set(endpoint, handler)
  return () => {
    loopbackRoutes.delete(endpoint)
    if (!loopbackRoutes.size) restoreFetch?.()
  }
}

type ArrivedEditor = { cwd: string; agentId: string; actionRunId: string; attemptId: string; cancel(): void }
type Overlap = { cancelExpected: boolean; hold(editor: ArrivedEditor): Promise<void>; otherSettled?: Promise<void> }
async function exerciseShippedCase(scenario: (typeof scenarios)[number], overlap?: Overlap) {
  const pushDelivery = scenario === 'reviewed-git-push'
  const deliver = pushDelivery || scenario === 'reviewed-git-delivery'
  const pagedBaseline = scenario === 'reviewer-paged-baseline'
  const originalSource = pagedBaseline ? `${before}// ${'old fixture text '.repeat(900).trimEnd()}\n` : before
  let deliveryRequested = false
  const noOp = scenario === 'doc-noop' || scenario === 'unread-doc-noop'
  const unreadNoOp = scenario === 'unread-doc-noop'
  const blindReview = scenario === 'blind-review'
  const wrongByteReview = scenario === 'wrong-byte-review'
  const pagedReview = scenario === 'paged-review'
  const triageRecovery = scenario === 'review-triage-recovery'
  const productRecovery = scenario === 'product-reviewer-recovery'
  const triageRouting = triageRecovery || productRecovery || scenario === 'review-triage-native'
  const specialistRisk = productRecovery ? 'product' : 'compatibility'
  const specialistRole = productRecovery ? 'product-reviewer' : 'compatibility-reviewer'
  const planWithTests = scenario === 'execute-plan-with-tests'
  const planExecution = scenario === 'execute-plan' || planWithTests
  const planSlug = 'proof-fixture'
  const planPath = `.agents/sessions/${planSlug}/PLAN.md`
  let planRestarted = false
  let issuedCheckpoint: string | undefined
  let submittedBadProof = false
  let submittedGoodProof = false
  const wrongPostimage = 'export const fixture = 3\n'
  const writingDocs = scenario === 'doc-writer' || scenario === 'partial-doc-writer' || noOp
  const coverageRepair = scenario === 'coverage-repair'
  const partial = scenario === 'partial-doc-writer'
  const unexecuted = scenario === 'test-writer-unexecuted'
  const wrongCase = scenario === 'test-writer-wrong-case'
  const missingAssertions = scenario === 'test-writer-no-assertions'
  const testNotProven = unexecuted || wrongCase || missingAssertions
  const selectedLaunches: Array<{ exitCode?: number | null; report?: string }> = []
  const writerRole = writingDocs ? 'doc-writer' : 'test-writer'
  const writerFile = writingDocs ? docFile : testFile
  const writerBytes = writingDocs ? docAfter : unexecuted ? testBytes.replace("test('fixture returns", "test.skip('fixture returns")
    : missingAssertions ? testBytes.replace('expect(fixture).toBe(2)', 'void fixture') : testBytes
  const reviewFiles = writingDocs || (planExecution && !planWithTests) ? [source] : [source, testFile]
  const prompt = planExecution ? `Execute P1.1 and change ${source} to export fixture = 2.${planWithTests ? ' Add tests for that behavior.' : ''}` : writingDocs
    ? `Change ${source} to export fixture = 2 and update ${docFile} to document the result.`
    : coverageRepair ? `Change ${source} to export fixture = 2.` : deliver
      ? `${testPrompt} Commit the reviewed change.${pushDelivery ? ' Push the feature branch to origin.' : ''}` : testPrompt
  const temp = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'openbuff-shipped-root-')),
  )
  const cwd = path.join(temp, 'repo')
  const events: PrintModeEvent[] = []
  let undoFetch: (() => void) | undefined
  let returnedHeldReply = false
  const compaction = planWithTests ? observePlanCompaction(events, source, before) : undefined
  const scriptErrors: string[] = []
  let reviewedFingerprint: string | undefined
  let reviewedScope: string[] | undefined
  let reviewedPostimages = false
  const abort = new AbortController()
  const counts = new Map<string, number>()
  const server = startFakeLlmServer({
    openAiReply(request: CapturedRequest) {
      const { body, text, path: requestPath } = request
      const model = String(body.model)
      const step = counts.get(model) ?? 0
      counts.set(model, step + 1)
      const names =
        (body.tools as Array<{ function: { name: string } }> | undefined)?.map(
          ({ function: fn }) => fn.name,
        ) ?? []
      const messages = (body.messages ?? []) as Array<{
        role: string
        content: unknown
      }>
      const toolEvidence = JSON.stringify(
        messages.filter(({ role }) => role === 'tool'),
      )
      const userContext = JSON.stringify(
        messages.filter(({ role }) => role === 'user'),
      )
      const reply = (): OpenAiFixtureReply => {
        if (model === 'root' && planExecution) {
          const claim = (taskId: string, expectedRevision: number, file = planPath) =>
            tool('update_plan_status', { path: file, expectedRevision, updates: [{ taskId, status: 'in_progress' }] })
          if (planRestarted) {
            if (compaction && step === 0) return compaction.requestRecall()
            if (step === (compaction ? 1 : 0)) {
              compaction?.assertRecall(request)
              return claim('P1.2', 2)
            }
            return { text: 'Next task claimed without replaying any edits.' }
          }
          if (step === 0) return claim('P1.1', 0, '.agents/sessions/foreign-fixture/PLAN.md')
          if (step === 1) return claim('P1.1', 0)
          const discovery = compaction?.beforeEditor(request, step)
          if (discovery) return discovery
          if (step === (compaction ? 6 : 2)) return tool('spawn_agents', { agents: [{ agent_type: 'editor', prompt: editorBrief }] })
          if (submittedGoodProof) return { text: 'The selected task was checkpointed.' }
          const receipt = userContext.match(/checkpoint receipt: (plan-gate:P1\.1:[a-f0-9]{24})/)?.[1]
          if (receipt) {
            issuedCheckpoint = receipt
            const receiptId = submittedBadProof ? receipt : 'unissued-proof'
            if (submittedBadProof) submittedGoodProof = true
            else submittedBadProof = true
            return tool('update_plan_status', {
              path: planPath, expectedRevision: 1, updates: [{ taskId: 'P1.1', status: 'done' }],
              checkpoint: { taskId: 'P1.1', phase: 'validation', passed: true, receiptIds: [receiptId] },
            })
          }
          if (step <= (compaction ? 9 : 5)) return { text: 'Waiting for the validation and reviewer gate.' }
          throw new Error('Execute Plan did not publish its live reviewed checkpoint receipt')
        }
        if (model === 'root' && step === 0) {
          return tool('spawn_agents', {
            agents: [{ agent_type: 'editor', prompt: editorBrief }],
          })
        }
        if (model === 'editor' && step === 0)
          return tool('read_files', { paths: [source] })
        if (
          model === 'editor' &&
          step === 1 &&
          toolEvidence.includes(before.trim())
        ) {
          return tool('edit_transaction', {
            edits: [
              {
                type: 'str_replace',
                path: source,
                replacements: [
                  { oldString: originalSource.trim(), newString: after.trim() },
                ],
              },
            ],
          })
        }
        if (model === 'editor' && step === 2)
          return { text: 'Source edit complete.' }
        if (
          model === 'test-writer' &&
          step === 0 &&
          text.includes(coverageRepair
            ? 'Author or extend tests that assert the changed behavior'
            : 'Write the requested regression/behavior coverage')
        ) {
          return tool('edit_transaction', {
            edits: [{ type: 'create', path: testFile, content: writerBytes }],
          })
        }
        if (
          model === 'test-writer' &&
          step === 1 &&
          toolEvidence.includes('file_mutation_result') &&
          toolEvidence.includes(getExactContentHash(writerBytes))
        ) {
          return tool('set_output', {
            schemaVersion: 1,
            status: 'completed',
            completionKind: 'changed',
            changedFiles: [testFile],
            evidence: [`${testFile} asserts fixture equals 2.`],
            requirementsAddressed: ['tests-required'],
            acceptanceCriteriaAddressed: ['tests-written'],
            unresolved: [],
            requestedValidation: [],
            testCases: [{ criterionId: 'tests-written', path: testFile, name: wrongCase ? 'absent criterion case' : caseName }],
            summary: 'Added one behavior test.',
          })
        }
        if (model === 'doc-writer' && noOp &&
            (unreadNoOp ? step === 0 : step === 1 && toolEvidence.includes(getExactContentHash(docAfter)))) {
          return tool('set_output', {
            schemaVersion: 1,
            status: 'completed',
            completionKind: 'noop',
            changedFiles: [],
            evidence: [`${docFile}: The Fixture section already states that fixture equals 2.`],
            requirementsAddressed: ['docs-required'],
            acceptanceCriteriaAddressed: ['docs-written'],
            unresolved: [],
            requestedValidation: [],
            summary: 'No documentation change was needed.',
          })
        }
        if (model === 'doc-writer' && step === 0)
          return tool('read_files', { paths: [source, docFile] })
        if (model === 'doc-writer' && step === 1 && toolEvidence.includes(docBefore.trim().split('\n').at(-1)!)) {
          return tool('edit_transaction', {
            edits: [{ type: 'str_replace', path: docFile, replacements: [{ oldString: '`fixture` equals 1.', newString: '`fixture` equals 2.' }] }],
          })
        }
        if (model === 'doc-writer' && step === 2 && toolEvidence.includes(getExactContentHash(docAfter))) {
          return tool('set_output', {
            schemaVersion: 1,
            status: partial ? 'partial' : 'completed',
            completionKind: 'changed',
            changedFiles: [docFile],
            evidence: [`Read ${source}; updated ${docFile}.`],
            requirementsAddressed: partial ? [] : ['docs-required'],
            acceptanceCriteriaAddressed: partial ? [] : ['docs-written'],
            unresolved: partial ? ['Required examples are still missing.'] : [],
            requestedValidation: [],
            summary: 'Updated the fixture documentation.',
          })
        }
        if (model === 'review-triage' && step < 4) {
          const outputTool = (body.tools as Array<{ function: { name: string; parameters: unknown } }>).find(
            ({ function: fn }) => fn.name === 'set_output',
          )
          expect(outputTool?.function.parameters).toMatchObject({
            required: ['data'],
            properties: { data: {
              required: ['assessed', 'recommendations'],
              properties: { recommendations: { items: {
                required: ['risk', 'evidenceId', 'reason'],
                properties: { risk: { enum: expect.arrayContaining(['compatibility', 'accessibility']) } },
              } } },
            } },
          })
          if (triageRouting) {
            const reason = 'The exported value changes. ' + 'Downstream consumers observe the new value. '.repeat(9)
            const data = {
              assessed: ['C1'],
              recommendations: [{ risk: specialistRisk, evidenceId: 'C1', reason }],
            }
            expect(userContext).toContain('+export const fixture = 2')
            if (triageRecovery && step === 0) return tool('set_output', {
              data: { ...data, recommendations: Array.from({ length: 11 }, () => ({ evidenceId: 'C1', reason })) },
            })
            if (triageRecovery && step === 1) {
              expect(userContext).toContain('The triage receipt was not stored')
              expect(toolEvidence).toContain("/recommendations/0 should have required property 'risk'")
            }
            return tool('set_output', triageRecovery ? { output: data } : { data })
          }
          return tool('set_output', { schemaVersion: 1, family: 'review-impact', assessed: [], recommendations: [] })
        }
        if (model === specialistRole && triageRouting) {
          const outputTool = (body.tools as Array<{ function: { name: string; parameters: { required?: string[]; properties?: object } } }>).find(
            ({ function: fn }) => fn.name === 'set_output',
          )?.function.parameters
          expect(outputTool?.required).toEqual(expect.arrayContaining(['verdict', 'snapshotFingerprint', 'reviewedFiles', 'requirementCoverage']))
          expect(outputTool?.properties).not.toHaveProperty('data')
          if (step === 0) return tool('read_files', { paths: [source] })
          if (productRecovery && step === 1) return tool('set_output', {
            data: '{"advisories":["Legacy note"],"family":"reviewer","findings":[],"requirementCoverage":[{"requirement":"Incomplete',
          })
          expect(step).toBe(productRecovery ? 2 : 1)
          expect(toolEvidence).toContain(after.trim())
          if (productRecovery) {
            expect(toolEvidence).toContain('data contained malformed or incomplete JSON text')
            expect(userContext).toContain('Keep your completed review and existing file reads')
            expect(userContext).toContain('Use top-level tool arguments')
          }
          const fingerprint = userContext.match(/Snapshot fingerprint \(echo exactly\): (v3:[a-f0-9]{64})/)?.[1]
          expect(fingerprint).toBeString()
          return tool('set_output', {
            schemaVersion: 1, family: 'reviewer', verdict: 'LOOKS_GOOD', snapshotFingerprint: fingerprint,
            reviewedFiles: [source], coverage: 'n/a', findings: [], requirementCoverage: [],
            dimensions: productRecovery ? {
              requirement_completeness: 'pass',
              end_to_end_feature_reachability: 'pass',
              user_visible_behavior_and_failure_states: 'not_applicable',
              acceptance_criteria_and_backward_compatibility: 'pass',
            } : {
              exported_api_and_type_compatibility: 'pass',
              serialization_and_persisted_formats: 'not_applicable',
              cli_config_and_environment_contracts: 'not_applicable',
              deprecation_and_consumer_migration: 'not_applicable',
            },
          })
        }
        const initialCoverageReview = coverageRepair && step < 2
        const thisReviewFiles = initialCoverageReview ? [source] : reviewFiles
        if (model === 'code-reviewer' && !blindReview &&
            (step === 0 || ((coverageRepair || wrongByteReview) && step === 2))) {
          if (deliver) {
            expect(userContext).toContain('Comparison HEAD:')
            expect(userContext).toContain('-export const fixture = 1')
            expect(userContext).toContain('+export const fixture = 2')
          }
          reviewedScope = userContext.match(/Gate-scope changed files: ([^\\\n]+)/)?.[1]?.trim().split(', ')
          reviewedPostimages = (writingDocs || initialCoverageReview || (planExecution && !planWithTests) ? [after] : [after, testBytes]).every((text) =>
            userContext.includes(createHash('sha256').update(text).digest('hex')),
          )
          if (wrongByteReview) writeFileSync(path.join(cwd, source), wrongPostimage)
          return pagedReview
            ? tool('read_files', { paths: [source], windows: [{ path: testFile, window: 1, windowSize: 2 }] })
            : tool('read_files', { paths: thisReviewFiles })
        }
        if (model === 'code-reviewer' && pagedReview && step === 1) {
          return tool('read_files', { windows: [{ path: testFile, window: 2, windowSize: 2 }] })
        }
        if (model === 'code-reviewer' && pagedBaseline && step >= 1 && step <= 3) {
          const head = userContext.match(/Comparison HEAD: ([a-f0-9]{40})/)?.[1]
          if (!head) throw new Error('The reviewer did not receive a comparison HEAD.')
          return tool('get_change_review_bundle', {
            expected_head: head, review_paths: [step === 3 ? testFile : source],
            max_chars: 8_000, patch_offset: step === 2 ? 8_000 : 0,
          })
        }
        if (model === 'git-committer' && deliver) {
          if (step === 0) return tool('run_terminal_command', { command: "git commit -m 'Change the fixture export'" })
          if (!toolEvidence.includes('Committed ')) {
            const last = JSON.parse(String(messages.findLast(({ role }) => role === 'tool')?.content ?? '{}'))
            throw new Error(`Scoped commit did not publish: ${String(last.errorMessage ?? last.stderr ?? last.stdout).slice(0, 700)}`)
          }
          return { text: 'The verified fixture tree was committed.' }
        }
        if (
          model === 'code-reviewer' &&
          (blindReview ? step < 2 :
            (step === (pagedBaseline ? 4 : pagedReview ? 2 : 1) || ((coverageRepair || wrongByteReview) && step === 3)) &&
            toolEvidence.includes((wrongByteReview ? wrongPostimage : after).trim()) &&
            (writingDocs || initialCoverageReview || (planExecution && !planWithTests) || toolEvidence.includes('toBe(2)')))
        ) {
          const fingerprint = userContext.match(
            /Snapshot fingerprint \(echo exactly\): (v3:[a-f0-9]{64})/,
          )?.[1]
          if (fingerprint) {
            reviewedFingerprint = fingerprint
            // Restore the exact pre-spawn bytes before the root rechecks. A
            // final tree hash alone cannot prove which bytes the child read.
            if (wrongByteReview) writeFileSync(path.join(cwd, source), after)
            return tool('set_output', {
              schemaVersion: 1,
              family: 'reviewer',
              verdict: initialCoverageReview ? 'NON_BLOCKING' : 'LOOKS_GOOD',
              snapshotFingerprint: fingerprint,
              reviewedFiles: thisReviewFiles,
              findings: [],
              coverage: initialCoverageReview ? 'missing' : 'covered',
              dimensions: {
                correctness: 'pass',
                security: 'pass',
                tests: 'pass',
                apiCompatibility: 'pass',
                performance: 'pass',
              },
              requirementCoverage: [
                {
                  requirement: prompt,
                  status: 'satisfied',
                  evidence: [`Read ${thisReviewFiles.join(', ')}.`],
                },
              ],
            })
          }
        }
        if (
          model === 'root' &&
          step >= 1 &&
          userContext.includes(
            'reviewer gate passed with LOOKS_GOOD for pending files:',
          )
        ) {
          if (deliver && !deliveryRequested) {
            deliveryRequested = true
            return tool('spawn_agents', { agents: [{ agent_type: 'git-committer',
              prompt: 'Commit the reviewed fixture source and its test.', params: { owned_paths: reviewFiles, push: pushDelivery },
            }] })
          }
          return { text: finalText }
        }
        // A joined editor spawn ends the SDK step, not the Base2 turn. Yield
        // no additional effects while the programmatic gate does its work.
        if (model === 'root' && step >= 1 && step <= 3)
          return { text: 'Awaiting the gate result.' }
        throw new Error(`Unexpected step or missing preceding tool evidence${pagedBaseline && model === 'code-reviewer'
          ? ` (${userContext.slice(-1500)})` : ''}`)
      }
      try {
        if (requestPath !== '/v1/chat/completions')
          throw new Error('Unexpected provider endpoint')
        const result = reply()
        if ('tool' in result && !names.includes(result.tool)) {
          throw new Error(
            `Provider catalog does not expose ${result.tool}; available: ${names.join(', ')}`,
          )
        }
        return result
      } catch (error) {
        scriptErrors.push(`${model} step ${step}: ${String(error)}`)
        abort.abort()
        return { text: 'Fixture script refused this unexpected request.' }
      }
    },
  })
  try {
    const endpoint = `${server.baseURL}/v1/chat/completions`
    undoFetch = bindLoopbackFetch(endpoint, async (input, init, native) => {
      const response = await native(input, { ...init, redirect: 'error' })
      if (!overlap || (counts.get('editor') ?? 0) !== 2 || returnedHeldReply) return response
      const json = typeof init?.body === 'string' ? init.body : ''
      if (JSON.parse(json || '{}').model !== 'editor') return response
      // The HTTP server has supplied a real edit call; hold all of it before
      // the SDK can dispatch. Both distinct editor reads must be complete.
      const reply = await response.text()
      expect(reply).toContain('edit_transaction')
      const editor = events.find((event): event is PrintModeSubagentStart => event.type === 'subagent_start' && event.agentType === 'editor')
      const read = events.find((event): event is PrintModeToolResult => event.type === 'tool_result' &&
        event.agentId === editor?.agentId && event.toolName === 'read_files')
      const action = read?.actionOutcome
      if (!editor?.agentId || !action?.runId || !action.attemptId || action.outcome !== 'succeeded')
        throw new Error('Expected an independently correlated editor read before the mutation rendezvous')
      await overlap.hold({ cwd, agentId: editor.agentId, actionRunId: action.runId, attemptId: action.attemptId, cancel: () => abort.abort() })
      returnedHeldReply = true
      return new Response(reply, { status: response.status, headers: response.headers })
    })
    const environment = {
      PATH: `${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      OPENBUFF_PROCESS_SUPERVISION: '0',
      OPENBUFF_TELEMETRY: '0',
      DO_NOT_TRACK: '1',
    }
    mkdirSync(path.join(cwd, 'src'), { recursive: true })
    writeFileSync(path.join(cwd, source), originalSource)
    writeFileSync(
      path.join(cwd, 'package.json'),
      JSON.stringify({
        name: 'openbuff-wire-fixture',
        private: true,
        packageManager: 'bun@1.4.4',
        scripts: { test: fixtureTestCommand },
      }),
    )
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd, env: environment, encoding: 'utf8' })
    git('init', '--quiet', '--template=')
    if (deliver) {
      git('config', 'user.name', 'Fixture')
      git('config', 'user.email', 'fixture@example.invalid')
    }
    git('add', source, 'package.json')
    if (coverageRepair) {
      const baselineTest = 'src/smoke.test.ts'
      writeFileSync(path.join(cwd, baselineTest), "import { test, expect } from 'bun:test'\ntest('fixture smoke', () => expect(1).toBe(1))\n")
      git('add', baselineTest)
    }
    if (unexecuted) {
      const unrelated = 'src/unrelated.test.ts'
      writeFileSync(path.join(cwd, unrelated), "import { test, expect } from 'bun:test'\ntest('unrelated passing test', () => expect(1).toBe(1))\n")
      git('add', unrelated)
    }
    if (planExecution) {
      mkdirSync(path.dirname(path.join(cwd, planPath)), { recursive: true })
      writeFileSync(path.join(cwd, planPath), '# Plan\n\n- [ ] P1.1 Update fixture behavior\n  - Acceptance: Fixture exports 2 and is reviewed.\n  - Validate: Run fixture tests.\n- [ ] P1.2 Verify next task continuation\n  - Acceptance: Independent future work.\n  - Validate: Run fixture tests.\n')
      if (planWithTests) {
        // Real model-visible tool history crosses the configured model window's
        // semantic trigger. No synthetic archive or history editing is needed.
        writeFileSync(path.join(cwd, pressureFile), pressureContent)
        git('add', planPath, pressureFile)
      } else {
        writeFileSync(path.join(cwd, testFile), testBytes)
        git('add', planPath, testFile)
      }
    }
    if (writingDocs) {
      mkdirSync(path.join(cwd, 'docs'))
      writeFileSync(path.join(cwd, docFile), noOp ? docAfter : docBefore)
      writeFileSync(path.join(cwd, testFile), testBytes)
      git('add', docFile, testFile)
    }
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '-qm',
      'fixture baseline',
    )
    expect(git('status', '--porcelain')).toBe('')
    const remote = path.join(temp, 'remote')
    const feature = 'feat/reviewed-fixture'
    if (pushDelivery) {
      git('branch', '-M', 'main')
      git('init', '--bare', '-q', '-b', 'main', remote)
      git('remote', 'add', 'origin', remote)
      git('push', '-u', 'origin', 'main')
      git('remote', 'set-head', 'origin', 'main')
      git('switch', '-qc', feature)
      git('push', '-u', 'origin', feature)
    }
    expect(existsSync(path.join(cwd, testFile))).toBe(writingDocs || (planExecution && !planWithTests))

    const agents = {
      base2: 'root',
      'base2-execute-plan': 'root',
      editor: 'editor',
      'test-writer': 'test-writer',
      'doc-writer': 'doc-writer',
      'code-reviewer': 'code-reviewer',
      'review-triage': 'review-triage',
      'compatibility-reviewer': 'compatibility-reviewer',
      'product-reviewer': 'product-reviewer',
      ...(deliver && { 'git-committer': 'git-committer' }),
    }
    const config = path.join(temp, 'config.json')
    writeFileSync(
      config,
      JSON.stringify({
        defaultModel: 'fixture/root',
        agents: Object.fromEntries(
          Object.entries(agents).map(([id, model]) => [id, `fixture/${model}`]),
        ),
        providers: {
          fixture: {
            type: 'openai-compatible',
            baseURL: `${server.baseURL}/v1`,
            models: Object.values(agents),
            ...(compaction ? { modelCapabilities: { root: { context: { windowTokens: compactionWindow } } } } : {}),
          },
        },
        indexing: { enabled: false },
        autoFileChangeHooks: false,
        fileChangeHooks: [
          {
            name: 'fixture-selected-test',
            command: `${hookTestRunner} ${coverageRepair ? './src/' : `./${testFile}`} && printf '${hookMessage}\\n'`,
            timeoutSeconds: 5,
          },
        ],
      }),
    )

    // Keep the embedding process in the original cwd. The shipped gate must
    // attest to bytes from the SDK's captured worktree, alongside host Git.
    expect(typeof bundledAgents.base2.handleSteps).toBe('string')
    const makeClient = () => new TestedClient({
      cwd,
      agentDefinitions: Object.values(bundledAgents),
      repositoryIntelligence: false,
      env: { PATH: environment.PATH },
      inheritEnv: false,
      // This is a scripted review, not a host-dependent optional scanner run.
      spawnSource(executable, argv, options) {
        if (argv?.includes('--reporter=junit')) {
          expect(path.basename(executable)).toBe('bun')
          expect(options?.cwd).toBe(cwd)
          expect(options?.shell).toBe(false)
          expect(options?.env?.PATH).toBe(environment.PATH)
          expect(argv.at(-1)).toBe(`./${testFile}`)
        }
        if (path.basename(executable) === 'semgrep') {
          throw Object.assign(new Error('Semgrep is outside the fixture'), {
            code: 'ENOENT',
          })
        }
        const child = spawn(executable, [...(argv ?? [])], options ?? {})
        if (argv?.includes('--reporter=junit')) {
          const report = argv.find(arg => arg.startsWith('--reporter-outfile='))?.slice('--reporter-outfile='.length)
          const observation: (typeof selectedLaunches)[number] = {}
          selectedLaunches.push(observation)
          child.once('close', (code) => {
            observation.exitCode = code
            if (report && existsSync(report)) observation.report = readFileSync(report, 'utf8')
          })
        }
        return child
      },
      knowledgeFiles: {},
      userKnowledgeFiles: {},
      harnessStateDir: path.join(temp, 'harness'),
      ...(deliver && { approvalMode: 'balanced' as const, requestApproval: async ({ action }) => {
        if (pushDelivery && action === 'push') return true
        throw new Error('Reviewed delivery should reuse the normal balanced-mode commit admission.')
      } }),
      logger: silentLogger,
      handleEvent: (event) => {
        events.push(event)
      },
      // The provider is local, but cold isolated CI can be CPU-throttled
      // during SDK setup before its first request reaches the fixture.
      runTimeoutMs: 25_000,
      hostConfiguration: {
        environment,
        platform: process.platform,
        invocationCwd: cwd,
        projectRoot: cwd,
        home: { kind: 'none' },
        globals: { kind: 'disabled' },
        selection: { kind: 'explicit', path: config, required: true },
        trust: { ancestorConfig: false, projectReadableRoots: false },
      },
    })
    const selectedPlan = planExecution ? {
      compactionPlanSession: planSlug,
      readCompactionRecoveryPlan: (session: string) => session === planSlug && existsSync(path.join(cwd, planPath))
        ? { session, artifactPaths: [planPath] } : undefined,
    } : {}
    const agent = planExecution ? 'base2-execute-plan' : 'base2'
    const result = await makeClient().run({ agent, prompt, signal: abort.signal, ...selectedPlan })
    if (deliver) {
      expect(scriptErrors).toEqual([])
      expect(git('log', '-1', '--format=%s').trim()).toBe('Change the fixture export')
      expect(git('show', `HEAD:${source}`)).toBe(after)
      expect(git('show', `HEAD:${testFile}`)).toBe(testBytes)
      expect(git('diff', '--cached', '--name-only')).toBe('')
      if (pushDelivery) {
        const terminal = events.flatMap(event => event.type === 'tool_result' && event.toolName === 'run_terminal_command'
          ? event.output.flatMap(part => part.type === 'json' && part.value && typeof part.value === 'object'
            ? [JSON.stringify(part.value).slice(0, 700)] : []) : [])
        expect(git('--git-dir', remote, 'rev-parse', feature), terminal.slice(-8).join('\n')).toBe(git('rev-parse', 'HEAD'))
        expect(git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}').trim()).toBe(`origin/${feature}`)
      }
    }

    if (overlap?.cancelExpected) {
      // Observe the cancelled tree again after the other real root has
      // finished validation. The late model reply has had a chance to arrive.
      await overlap.otherSettled
      expect(returnedHeldReply).toBe(true)
      expect(scriptErrors).toEqual([])
      expect(result.runOutcome?.termination).toBe('cancelled')
      expect(events.some((event) => (event.type === 'tool_call' || event.type === 'tool_result') && event.toolName === 'edit_transaction')).toBe(false)
      expect(readFileSync(path.join(cwd, source), 'utf8')).toBe(before)
      expect(existsSync(path.join(cwd, testFile))).toBe(false)
      expect(selectedLaunches).toEqual([])
      const status = git('status', '--porcelain', '--untracked-files=all').trimEnd().split('\n').filter(Boolean)
      const bookkeeping = new Set([
        '?? .openbuff/memory/memory-v2.sqlite', '?? .openbuff/memory/memory-v2.sqlite-shm',
        '?? .openbuff/memory/memory-v2.sqlite-wal', '?? .openbuff/memory/task-memory.json',
        '?? .openbuff/telemetry/base2-gate.jsonl',
      ])
      expect(status.filter(line => !bookkeeping.has(line))).toEqual([])
      return
    }
    if (overlap) expect(returnedHeldReply).toBe(true)
    const transcript = JSON.stringify({
      output: result.output,
      requests: Array.from(counts),
      hooks: events.flatMap((event) =>
        event.type !== 'tool_result' || event.toolName !== 'run_file_change_hooks' ? [] :
          event.output.flatMap((part) => part.type === 'json' && Array.isArray(part.value)
            ? part.value.flatMap((item) => {
                if (!item || typeof item !== 'object' || Array.isArray(item)) return []
                const { hookName, executionStatus, stdout, stderr } = item
                return [{ hookName, executionStatus, stdout, stderr }]
              })
            : []),
      ),
      scriptErrors,
      writerPhase: result.sessionState?.mainAgentState.base2ActiveWork?.latestWorkSummary,
      routing: scenario === 'test-writer' ? events.filter((event) => event.type === 'tool_result' && ['get_build_targets', 'get_affected_tests'].includes(event.toolName)) : undefined,
    })
    expect(readFileSync(path.join(cwd, source), 'utf8'), transcript).toBe(after)
    const toolResults = events.filter((event) => event.type === 'tool_result')
    const resultForCall = (callId: string | undefined) =>
      toolResults.find((event) => event.toolCallId === callId)
    const value = (event: PrintModeToolResult | undefined) => {
      const part = event?.output[0]
      return part?.type === 'json' ? part.value : undefined
    }
    const completedChild = (agentType: string, final = false) => {
      const starts = events.filter(
        (event): event is PrintModeSubagentStart =>
          event.type === 'subagent_start' && event.agentType === agentType,
      )
      const start = final ? starts.at(-1) : starts[0]
      const finish = events.find(
        (event): event is PrintModeSubagentFinish =>
          event.type === 'subagent_finish' && event.agentId === start?.agentId,
      )
      expect(start?.spawnToolCallId, transcript).toBeString()
      expect(finish, transcript).toMatchObject({
        runOutcome: { termination: 'completed' },
      })
      expect(finish?.error).toBeUndefined()
      return start!
    }
    const confirmedMutation = (
      agentId: string,
      file: string,
      expectedContent: string,
    ) => {
      const event = toolResults.find(
        (item) =>
          item.toolName === 'edit_transaction' && item.agentId === agentId,
      )
      const mutation = fileMutationResultV1Schema.parse(value(event))
      expect(mutation).toMatchObject({
        outcome: 'applied',
        receiptId: expect.any(String),
        authorityReceipt: {
          status: 'committed',
          receiptId: mutation.receiptId,
        },
        actions: [
          {
            path: file,
            outcome: 'applied',
            afterHash: getExactContentHash(expectedContent),
          },
        ],
      })
      return { event: event!, receiptId: mutation.receiptId }
    }
    const editor = completedChild('editor')
    const editorMutation = confirmedMutation(editor.agentId, source, after)
    const editorJoin = value(resultForCall(editor.spawnToolCallId))
    expect(editorJoin).toMatchObject([
      {
        agentType: 'editor',
        agentReceipt: {
          agentId: editor.agentId,
          status: 'completed',
          changedFiles: [
            { path: source, mutationReceiptId: editorMutation.receiptId },
          ],
        },
      },
    ])

    if (planExecution) {
      expect(scriptErrors, transcript).toEqual([])
      expect(result.runOutcome?.termination, transcript).toBe('completed')
      const reviewer = completedChild('code-reviewer')
      expect(reviewedScope?.toSorted()).toEqual(reviewFiles.toSorted())
      expect(reviewedPostimages).toBe(true)
      const hooks = toolResults.filter(event => event.toolName === 'run_file_change_hooks')
      expect(hooks).toHaveLength(1)
      expect(value(hooks[0])).toMatchObject([{
        hookName: 'fixture-selected-test', executionStatus: { kind: 'exited', exitCode: 0, source: 'host' },
        stdout: expect.stringContaining(hookMessage), stderr: expect.stringContaining('1 pass'),
      }])
      const main = result.sessionState?.mainAgentState
      expect(main?.base2GateVerification).toMatchObject({
        runId: main?.runId, validation: 'passed', review: 'passed', workRemaining: false,
        snapshotFingerprint: reviewedFingerprint,
      })
      const reviews = main?.base2ActiveWork?.reviewReceipts as Array<Record<string, unknown>> | undefined
      expect(reviews?.filter(receipt => receipt.readEvidence === 'native-v1' && receipt.verdict === 'LOOKS_GOOD')).toHaveLength(1)
      expect(selectedLaunches, transcript).toHaveLength(planWithTests ? 1 : 0)
      if (planWithTests) {
        const writer = completedChild('test-writer')
        const mutation = confirmedMutation(writer.agentId, testFile, testBytes)
        expect(readFileSync(path.join(cwd, testFile), 'utf8')).toBe(testBytes)
        const joined = value(resultForCall(writer.spawnToolCallId))
        expect(Array.isArray(joined) ? joined[0] : joined).toMatchObject({
          agentReceipt: { status: 'completed', changedFiles: [{ path: testFile, mutationReceiptId: mutation.receiptId }] },
        })
        assertNamedBunCase(selectedLaunches)
        const order = [editorMutation.event, mutation.event, hooks[0], reviewer, resultForCall(reviewer.spawnToolCallId)]
          .map(event => events.indexOf(event!))
        expect(order.every((index, i) => index >= 0 && (i === 0 || index > order[i - 1]!))).toBe(true)
      }
      const planUpdates = toolResults.filter(event => event.toolName === 'update_plan_status')
      const attempts = planUpdates.map(value)
      expect(attempts, JSON.stringify({ attempts, transcript, gate: result.sessionState?.mainAgentState.base2GateVerification, proof: result.sessionState?.mainAgentState.planExecutionProof, claim: result.sessionState?.mainAgentState.planExecutionClaim })).toHaveLength(4)
      expect(JSON.stringify(attempts[0])).toContain('plan_session_scope_mismatch')
      expect(attempts[1]).toMatchObject({ revision: 1 })
      expect(JSON.stringify(attempts[2])).toContain('plan_checkpoint_unverified')
      expect(attempts[3]).toMatchObject({ revision: 2 })
      expect(events.indexOf(planUpdates[3]!)).toBeGreaterThan(events.indexOf(resultForCall(reviewer.spawnToolCallId)!))
      compaction?.assertBeforeMutation(main, editorMutation.event)
      const statePath = path.join(cwd, path.dirname(planPath), 'STATE.json')
      expect(issuedCheckpoint).toMatch(/^plan-gate:P1\.1:[a-f0-9]{24}$/)
      const acceptedCheckpoint = { taskId: 'P1.1', phase: 'validation', passed: true, receiptIds: [issuedCheckpoint] }
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({ revision: 2, checkpoint: acceptedCheckpoint })
      expect(readFileSync(path.join(cwd, planPath), 'utf8')).toContain('- [x] P1.1')
      expect(readFileSync(path.join(cwd, planPath), 'utf8')).toContain('- [ ] P1.2')
      expect(existsSync(path.join(cwd, '.agents/sessions/foreign-fixture'))).toBe(false)

      planRestarted = true
      counts.clear()
      const stop = events.length
      const checkpoint = path.join(temp, 'run-checkpoint.json')
      if (compaction) writeFileSync(checkpoint, JSON.stringify(result))
      const resumed = await makeClient().run({
        agent, prompt: 'Claim the next pending plan task only.', signal: abort.signal, ...selectedPlan,
        ...(compaction ? { previousRun: JSON.parse(readFileSync(checkpoint, 'utf8')) } : {}),
      })
      expect(resumed.runOutcome?.termination, JSON.stringify({ scriptErrors, output: resumed.output })).toBe('completed')
      expect(scriptErrors).toEqual([])
      expect(resumed.sessionState?.mainAgentState.runId).toBeString()
      expect(resumed.sessionState?.mainAgentState.runId).not.toBe(main?.runId)
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({ revision: 3, currentTask: 'P1.2', checkpoint: null })
      expect(readFileSync(path.join(cwd, planPath), 'utf8')).toContain('- [x] P1.1')
      const restartEvents = events.slice(stop)
      expect(restartEvents.filter(event => event.type === 'tool_result' && event.toolName === 'recall_context')).toHaveLength(compaction ? 1 : 0)
      expect(restartEvents.filter(event => event.type === 'tool_result' && event.toolName === 'update_plan_status')).toHaveLength(1)
      expect(restartEvents.some(event => event.type === 'tool_call' && event.toolName === 'edit_transaction')).toBe(false)
      expect(readFileSync(path.join(cwd, source), 'utf8')).toBe(after)
      expect(readFileSync(path.join(cwd, testFile), 'utf8')).toBe(testBytes)
      expect(selectedLaunches).toHaveLength(planWithTests ? 1 : 0)
      return
    }
    const writer = completedChild(writerRole)
    expect(readFileSync(path.join(cwd, writerFile), 'utf8')).toBe(writerBytes)
    const writerMutation = noOp ? undefined : confirmedMutation(
      writer.agentId,
      writerFile,
      writerBytes,
    )
    if (noOp) expect(toolResults.some((event) =>
      event.agentId === writer.agentId && event.toolName === 'edit_transaction',
    )).toBe(false)
    const writerJoin = resultForCall(writer.spawnToolCallId)
    const writerResult = value(writerJoin)
    // Inference and even a committed file are not proof the parent received
    // a valid receipt. An undefined member of the raw receipt used to turn
    // this real inline join into a native malformed_result.
    expect(Array.isArray(writerResult) ? writerResult[0] : writerResult, transcript).toMatchObject({
      agentReceipt: {
        agentId: writer.agentId,
        status: partial ? 'partial' : 'completed',
        outcome: 'ok',
        errors: [],
        changedFiles: writerMutation
          ? [{ path: writerFile, mutationReceiptId: writerMutation.receiptId }]
          : [],
      },
    })

    const hooks = toolResults.filter(
      (event) => event.toolName === 'run_file_change_hooks',
    )
    // The runner actually selected this test path; no shell or package-wide
    // green result can be substituted for the exact named case.
    expect(selectedLaunches).toHaveLength(!writingDocs && !coverageRepair ? 1 : 0)
    if (testNotProven) {
      expect(scriptErrors, transcript).toEqual([])
      expect(counts.has('code-reviewer')).toBe(false)
      expect(hooks).toHaveLength(0)
      expect(result.sessionState?.mainAgentState.base2ActiveWork).toMatchObject({
        currentPhase: 'blocked', lastReviewerGateSkipReason: 'test-writer-incomplete',
        latestWorkSummary: expect.stringContaining('did not confirm a non-skipped case'),
      })
      return
    }
    if (partial || unreadNoOp) {
      expect(scriptErrors, transcript).toEqual([])
      expect(counts.get('doc-writer')).toBe(unreadNoOp ? 1 : 3)
      expect(counts.has('code-reviewer')).toBe(false)
      expect(hooks).toHaveLength(0)
      expect(result.sessionState?.mainAgentState.base2GateVerification?.review).not.toBe('passed')
      expect(result.sessionState?.mainAgentState.base2ActiveWork).toMatchObject({
        currentPhase: 'blocked',
        lastReviewerGateSkipReason: 'doc-writer-incomplete',
        auxWriterRequests: { docs: prompt },
      })
      return
    }
    if (blindReview || wrongByteReview) {
      expect(scriptErrors, transcript).toEqual([])
      const reviewers = events.filter((event): event is PrintModeSubagentStart =>
        event.type === 'subagent_start' && event.agentType === 'code-reviewer',
      )
      expect(reviewers).toHaveLength(2)
      expect(counts.get('code-reviewer')).toBe(blindReview ? 2 : 4)
      expect(reviewedFingerprint).toMatch(/^v3:[a-f0-9]{64}$/)
      expect(toolResults.filter((event) => event.toolName === 'read_files' &&
        reviewers.some((reviewer) => reviewer.agentId === event.agentId))).toHaveLength(blindReview ? 0 : 2)
      expect(result.sessionState?.mainAgentState.base2GateVerification?.review).not.toBe('passed')
      expect(result.sessionState?.mainAgentState.base2ActiveWork).toMatchObject({
        reviewerProtocolAttestationFailed: true,
        openReviewerBlockers: expect.arrayContaining([expect.stringContaining('did not read the exact snapshot bytes')]),
      })
      expect(result.sessionState?.mainAgentState.base2ActiveWork?.reviewReceipts ?? []).toEqual([])
      return
    }
    expect(hooks, transcript).toHaveLength(coverageRepair ? 2 : 1)
    const finalHook = hooks.at(-1)!
    expect(value(finalHook)).toMatchObject([
      {
        hookName: 'fixture-selected-test',
        executionStatus: { kind: 'exited', exitCode: 0, source: 'host' },
        stdout: expect.stringContaining(hookMessage),
        stderr: expect.stringMatching(coverageRepair ? /\b2 pass\b/ : /\b1 pass\b/),
      },
    ])
    const reviewer = completedChild('code-reviewer', true)
    if (triageRouting) {
      const triage = completedChild('review-triage')
      const specialist = completedChild(specialistRole)
      if (productRecovery) {
        expect(events.filter(event => event.type === 'subagent_start' && event.agentType === specialistRole)).toHaveLength(1)
        const specialistTools = toolResults.filter(event => event.agentId === specialist.agentId)
        expect(specialistTools.filter(event => event.toolName === 'read_files')).toHaveLength(1)
        expect(specialistTools.filter(event => event.toolName === 'set_output').map(value)).toEqual([
          expect.objectContaining({ errorMessage: expect.stringContaining('malformed or incomplete JSON text') }),
          expect.objectContaining({ message: 'Output set' }),
        ])
        expect(value(resultForCall(specialist.spawnToolCallId))).toMatchObject([{
          agentReceipt: { outcome: 'ok', review: { verdict: 'LOOKS_GOOD', reviewedFiles: [source] } },
        }])
      }
      const triageOutputs = toolResults.filter(event => event.agentId === triage.agentId && event.toolName === 'set_output')
      expect(triageOutputs.map(value), transcript).toEqual([
        ...(triageRecovery ? [expect.objectContaining({ errorMessage: expect.stringContaining("/recommendations/0 should have required property 'risk'") })] : []),
        expect.objectContaining({ message: 'Output set' }),
      ])
      expect(value(resultForCall(triage.spawnToolCallId))).toMatchObject([{
        agentType: 'review-triage',
        value: { type: 'structuredOutput', value: {
          schemaVersion: 1, family: 'review-impact', assessed: ['C1'],
          recommendations: [{ risk: specialistRisk, evidenceId: 'C1', reason: expect.stringMatching(/^.{1,319}…$/u) }],
        } },
        agentReceipt: { outcome: 'ok' },
      }])
      expect(specialist.params).toMatchObject({ files: [source], snapshot_id: expect.stringMatching(/^v3:[a-f0-9]{64}$/) })
      expect(events.indexOf(specialist)).toBeGreaterThan(events.indexOf(triageOutputs.at(-1)!))
      expect(events.indexOf(reviewer)).toBeGreaterThan(events.indexOf(specialist))
    }
    if (pagedReview) expect(counts.get('code-reviewer')).toBe(3)
    if (coverageRepair) {
      expect(counts.get('code-reviewer')).toBe(4)
      expect(completedChild('code-reviewer').agentId).not.toBe(reviewer.agentId)
      expect(events.indexOf(hooks[0]!)).toBeLessThan(events.indexOf(writer))
      expect(events.some((event) => event.type === 'subagent_start' && event.agentType === 'repair-editor')).toBe(false)
    }
    const reviewerJoin = resultForCall(reviewer.spawnToolCallId)
    expect(reviewedFingerprint).toMatch(/^v3:[a-f0-9]{64}$/)
    expect(reviewedScope).toEqual(expect.arrayContaining(reviewFiles))
    expect(reviewedPostimages).toBe(true)
    expect(value(reviewerJoin)).toMatchObject([
      {
        agentType: 'code-reviewer',
        agentReceipt: {
          agentId: reviewer.agentId,
          status: 'completed',
          outcome: 'ok',
          review: {
            verdict: 'LOOKS_GOOD',
            snapshotFingerprint: reviewedFingerprint,
            reviewedFiles: reviewFiles,
            coverage: 'covered',
          },
        },
      },
    ])
    const order = [
      editorMutation.event,
      writerMutation?.event ?? writer,
      writerJoin!,
      finalHook,
      reviewer,
      reviewerJoin!,
    ].map((event) => events.indexOf(event))
    expect(
      order.every(
        (index, i) => index >= 0 && (i === 0 || index > order[i - 1]!),
      ),
    ).toBe(true)
    expect(scriptErrors, transcript).toEqual([])
    expect(result.sessionState?.mainAgentState.base2ActiveWork?.reviewReceipts).toEqual(expect.arrayContaining([
      expect.objectContaining({ reviewer: 'code-reviewer', verdict: 'LOOKS_GOOD', readEvidence: 'native-v1' }),
    ]))
    expect(result.sessionState?.mainAgentState.base2GateVerification).toMatchObject({
      version: 1, validation: 'passed', review: 'passed', workRemaining: false,
      runId: result.sessionState?.mainAgentState.runId,
    })
    expect(result.runOutcome?.termination, transcript).toBe('completed')
    expect(result.output.type).toBe('lastMessage')
    expect(JSON.stringify(result.output)).toContain(finalText)
  } finally {
    undoFetch?.()
    server.stop()
    rmSync(temp, { recursive: true, force: true })
  }
}

test.each(scenarios)(
  'bundled base2 joins the real %s and only advances completed deliverables',
  (scenario) => exerciseShippedCase(scenario),
  55_000,
)

test('simultaneous shipped roots isolate action identities, validation and cancellation', async () => {
  const held = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const
  const both = Promise.withResolvers<void>()
  const editors = new Map<number, ArrivedEditor>()
  const survivorSettled = Promise.withResolvers<void>()
  const lanes = held.map(({ promise }, index) => {
    const lane = exerciseShippedCase('test-writer', {
      cancelExpected: index === 0,
      otherSettled: index === 0 ? survivorSettled.promise : undefined,
      async hold(editor) {
        if (editors.has(index)) throw new Error('Repeated rendezvous attempt')
        editors.set(index, editor)
        if (editors.size === held.length) both.resolve()
        await promise
      },
    })
    return index === 0 ? lane : lane.finally(() => survivorSettled.resolve())
  })
  try {
    await Promise.race([both.promise, ...lanes.map(lane => lane.then(() => {
      if (editors.size !== 2) throw new Error('A shipped root exited before both edits were held')
    }))])
    const cancelled = editors.get(0)!
    const survivor = editors.get(1)!
    for (const key of ['cwd', 'agentId', 'actionRunId', 'attemptId'] as const)
      expect(cancelled[key]).not.toBe(survivor[key])
    cancelled.cancel()
  } finally {
    for (const gate of held) gate.resolve()
    const joined = await Promise.allSettled(lanes)
    const failed = joined.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
  }
}, 55_000)
