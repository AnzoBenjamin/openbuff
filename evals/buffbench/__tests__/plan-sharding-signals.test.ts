import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { auditCoverageDomains } from '@codebuff/common/tools/params/tool/audit-intelligence'
import { getExactContentHash } from '@codebuff/common/util/content-hash'

import { dispatchNativeAuditTool } from '../../../sdk/src/tools/audit-intelligence'
import { createNodeFileSystem } from '../../../sdk/src/tools/node-filesystem'
import { getFilesStructured } from '../../../sdk/src/tools/read-files'
import { writeAuditFindings } from '../../../sdk/src/tools/write-audit-findings'
import {
  buildCoverageMatrix,
  buildPlannerOutputCoverage,
  classifyBreadth,
  classifyPrompt,
  computePlanShardingSignals,
  evaluateMinimumShardRule,
  evaluateShardingVerdict,
  evaluateSubsystemEnumeration,
  extractSpawnAgentsCalls,
} from '../plan-sharding-signals'

import type {
  PrintModeEvent,
  PrintModeToolCall,
  PrintModeToolResult,
} from '@codebuff/common/types/print-mode'

const broadPrompt = 'Audit the whole codebase across sdk, cli, and agents.'
const focusedPrompt = 'Audit the security checks in sdk/src/auth.ts'
const rootId = 'root-instance'
const snapshotId = 'snapshot-1'
const sessionSlug = 'audit-session'
const dirs = ['sdk', 'cli', 'agents']
const files = dirs.map((dir) => `${dir}/export.ts`)
const allDomains = [...auditCoverageDomains]
const artifactFor = (shard: string) =>
  `.agents/sessions/${sessionSlug}/findings/${shard}.md`

function call(
  toolName: string,
  toolCallId: string,
  input: PrintModeToolCall['input'],
  agentId = rootId,
): PrintModeToolCall {
  return {
    type: 'tool_call',
    toolName,
    toolCallId,
    input,
    agentId,
    ...(agentId !== rootId && { parentAgentId: rootId }),
  }
}
function result(call: PrintModeToolCall, value: unknown): PrintModeToolResult {
  return {
    ...call,
    type: 'tool_result',
    output: [{ type: 'json', value } as PrintModeToolResult['output'][number]],
  }
}
function text(text: string): PrintModeEvent {
  return { type: 'text', text }
}
function started(
  agentType: string,
  agentId: string,
  spawnToolCallId: string,
  spawnIndex: number,
): Extract<PrintModeEvent, { type: 'subagent_start' }> {
  return {
    type: 'subagent_start',
    agentType,
    agentId,
    displayName: agentType,
    onlyChild: false,
    parentAgentId: rootId,
    spawnToolCallId,
    spawnIndex,
  }
}
function finished(start: ReturnType<typeof started>): PrintModeEvent {
  return {
    ...start,
    type: 'subagent_finish',
    runOutcome: { termination: 'completed' },
  }
}
function spawnRow(
  start: ReturnType<typeof started>,
  output: Record<string, unknown>,
) {
  const { agentId, agentType, spawnIndex } = start
  return {
    agentId,
    agentType,
    spawnIndex,
    value: output,
    agentReceipt: {
      schemaVersion: 1,
      status: 'completed',
      outcome: 'ok',
      agentId,
      receiptId: `r-${agentId}`,
      taskId: `task-${agentId}`,
      role: agentType === 'file-picker' ? 'explorer' : 'general',
      runOutcome: { termination: 'completed' },
      changedFiles: [], requirementsAddressed: [], acceptanceCriteriaAddressed: [], findingsAddressed: [],
      evidence: [], assumptions: [], unresolved: [], requestedValidation: [], artifacts: [], errors: [],
      output,
    },
  }
}

const fixtureInventory = {
  schemaVersion: 1,
  snapshotId,
  sourceBinding: { status: 'complete', identity: 'full-file-sha256' },
  files,
  subsystems: dirs.map((id) => ({ id })),
  directoryDispositions: dirs.map((id) => ({
    id,
    status: 'inventoried',
    reason: 'in scope',
  })),
}
function mockCoverage(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    snapshotId,
    complete: true,
    inspectionComplete: true,
    readinessComplete: false,
    assurance: 'source_inspection',
    sourceBinding: { status: 'current', snapshotId },
    featureAssessments: [
      {
        feature: 'export',
        assurance: 'source_inspection',
        status: 'runtime_wired_without_failure_coverage',
        runtimeReadiness: 'not_assessed',
        missing: ['failureStates'],
      },
    ],
    invalidReceipts: [],
    uncoveredSubsystems: [],
    uncoveredFiles: [],
    incompleteFeatures: [],
    outOfScope: [],
    ...overrides,
  }
}
function structuralFor(
  file: string,
  index: number,
  options: {
    domains?: typeof allDomains
    snapshot?: string
    slug?: string
  } = {},
) {
  return {
    schema_version: 1,
    snapshot_id: options.snapshot ?? snapshotId,
    shard_id: `shard-${index}`,
    subsystem_ids: [file.split('/')[0]],
    files: [file],
    domains: options.domains ?? allDomains,
    artifact: {
      session_slug: options.slug ?? sessionSlug,
      content_hash: getExactContentHash(`shard-${index}`),
    },
  }
}
function compactReceipt(structuralReceipt: ReturnType<typeof structuralFor>) {
  const artifactPath = `.agents/sessions/${structuralReceipt.artifact.session_slug}/findings/${structuralReceipt.shard_id}.md`
  return {
    artifactPath,
    artifacts: [artifactPath],
    contentHash: structuralReceipt.artifact.content_hash,
    structuralReceipt,
    findingCount: 0,
    severityCounts: { LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 },
    coverage: { subsystemCount: 1, featureCount: 0, fileCount: 1 },
  }
}

/** Runtime-shaped PrintMode rows, ordered as discovery join -> audit join -> native evaluation. */
function trace(
  options: {
    inventory?: Record<string, unknown>
    receipts?: readonly ReturnType<typeof compactReceipt>[]
    gate?: Record<string, unknown>
    gateInput?: Record<string, unknown>
    wrongPicker?: boolean
    wrongAssignment?: boolean
    wrongWriteCoverage?: boolean
    borrowedReceipt?: boolean
    duplicateSlot?: boolean
    missingJoin?: boolean
    unjoinedWrite?: boolean
  } = {},
): PrintModeEvent[] {
  const inventory = options.inventory ?? fixtureInventory
  const receipts =
    options.receipts ??
    files.map((file, index) => compactReceipt(structuralFor(file, index)))
  const id = inventory.snapshotId as string
  const structure = call('inspect_codebase_structure', 'inventory', {})
  const discovery = call('spawn_agents', 'discover', {
    agents: receipts.map(() => ({ agent_type: 'file-picker' })),
  })
  const pickers = receipts.map((_, index) =>
    started('file-picker', `picker-${index}`, discovery.toolCallId, index),
  )
  const pickerRows = pickers.map((start, index) =>
    spawnRow(start, {
      status: 'completed',
      files: receipts[index].structuralReceipt.files.map((path) => ({
        path,
        summary: 'candidate',
        basis: 'live',
      })),
      retrieval: {
        kind: 'file_retrieval_receipt',
        version: 1,
        pathBasis: 'project-relative',
        status: 'complete',
      },
    }),
  )
  const audit = call('spawn_agents', 'audit', {
    agents: receipts.map(({ structuralReceipt }, index) => ({
      agent_type: 'general-agent',
      params: {
        snapshotId: id,
        sessionSlug,
        shardId: structuralReceipt.shard_id,
        auditDiscoveryAgentId: `picker-${options.wrongPicker && index === 0 ? 1 : index}`,
        filePaths: options.wrongAssignment && index === 0 ? ['other.ts'] : structuralReceipt.files,
      },
    })),
  })
  const audits = receipts.map((_, index) =>
    started('general-agent', `auditor-${index}`, audit.toolCallId, index),
  )
  const writeEvents = audits.flatMap((start, index) => {
    const receipt = receipts[index].structuralReceipt
    const write = call(
      'write_audit_findings',
      `write-${index}`,
      {
        sessionSlug,
        shardId: receipt.shard_id,
        snapshotId: id,
        findings: [],
        noIssuesFound: true,
        coverage: {
          subsystemIds: receipt.subsystem_ids,
          domains: options.wrongWriteCoverage && index === 0 ? ['correctness'] : receipt.domains,
          files: receipt.files,
          featureIds: [],
        },
      },
      options.unjoinedWrite && index === 0 ? 'foreign-agent' : start.agentId,
    )
    return [write, result(write, receipts[index])]
  })
  const gate = call('evaluate_audit_coverage', 'gate', {
    snapshot_id: id,
    structural_receipts: receipts.map((r) => r.structuralReceipt),
    features: [
      {
        schema_version: 1,
        snapshot_id: id,
        feature: 'export',
        evidence_kind: 'heuristic',
        evidence: {
          entrypoints: [],
          implementation: ['sdk/export.ts'],
          consumers: [],
          tests: [],
          docs: [],
          failure_states: [],
        },
      },
    ],
    ...options.gateInput,
  })
  return [
    structure,
    result(structure, inventory),
    discovery,
    ...pickers,
    ...pickers.map(finished),
    result(discovery, pickerRows),
    audit,
    ...audits,
    ...writeEvents,
    ...audits.map(finished),
    ...(!options.missingJoin
      ? [
          result(
            audit,
            audits.map((start, index) => {
              const member = spawnRow(start, { summary: 'Done' })
              if (index === 1 && options.duplicateSlot) member.spawnIndex = 0
              if (index === 1 && options.borrowedReceipt) member.agentReceipt.receiptId = 'r-auditor-0'
              return member
            }),
          ),
        ]
      : []),
    gate,
    result(gate, options.gate ?? mockCoverage()),
    text('Audited agents, sdk and cli. All domains covered.'),
  ]
}

const compute = (
  events: PrintModeEvent[],
  overrides: Partial<Parameters<typeof computePlanShardingSignals>[0]> = {},
) => computePlanShardingSignals({ events, prompt: broadPrompt, ...overrides })
const evaluate = (
  events: PrintModeEvent[],
  overrides: Partial<Parameters<typeof computePlanShardingSignals>[0]> = {},
) => evaluateShardingVerdict(compute(events, overrides))

describe('audit routing and trace diagnostics', () => {
  test('classifies focused, broad, and unrelated work', () => {
    expect(classifyPrompt(broadPrompt)).toBe('audit')
    expect(classifyPrompt('Implement a login flow.')).toBe('implementation')
    expect(classifyPrompt('How does path cleanup work?')).toBe('question')
    expect(classifyBreadth(broadPrompt)).toMatchObject({
      kind: 'broad-audit',
      domains: ['agents', 'cli', 'sdk'],
    })
    expect(classifyBreadth(focusedPrompt).kind).toBe('single-target')
    expect(classifyBreadth('Audit `sdk/a.ts` and `cli/b.ts`').kind).not.toBe(
      'single-target',
    )
    expect(classifyBreadth('Audit the auth authoring flow').domains).toEqual([
      'auth',
    ])
    expect(classifyBreadth('Audit the authoring flow').domains).not.toContain(
      'auth',
    )
    expect(classifyBreadth('Audit the SDK').kind).toBe('unclear')
    expect(
      classifyBreadth('Audit indexing, context gathering and UX flow issues.')
        .domains,
    ).toEqual(['cli', 'indexer', 'runtime'])
    expect(
      evaluate(
        [call('read_files', 'focused', { paths: ['sdk/src/auth.ts'] })],
        { prompt: focusedPrompt },
      ),
    ).toMatchObject({ verdict: 'skip', coverageEvidence: 'not-required' })
  })
  test('real root children count for diagnostics, nested calls do not', () => {
    const events = trace()
    events.push(
      call(
        'spawn_agents',
        'nested',
        { agents: [{ agent_type: 'file-picker' }] },
        'picker-0',
      ),
    )
    expect(extractSpawnAgentsCalls(events).map((c) => c.agentCount)).toEqual([
      3, 3,
    ])
    expect(compute(events)).toMatchObject({
      peakConcurrency: 3,
      filePickerCount: 3,
      auditShardCount: 3,
      totalRequestedAgents: 6,
    })
  })
  test('a codesearch-only audit is unverified, not a focused pass', () => {
    expect(evaluate([call('code_search', 'lone-search', {})])).toMatchObject({
      verdict: 'fail',
      signals: { singleCodesearchOnly: true },
    })
  })
})

describe('verified structural coverage scoring', () => {
  test('actual paired findings and independently verified features pass source inspection only', () => {
    const signals = compute(trace())
    expect(
      evaluateMinimumShardRule({ signals, breadth: signals.breadth }),
    ).toMatchObject({ actualPairs: 3, requiredPairs: 3, satisfies: true })
    expect(
      buildCoverageMatrix({ signals, breadth: signals.breadth }).entries,
    ).toHaveLength(3 * allDomains.length)
    expect(evaluateShardingVerdict(signals)).toMatchObject({
      verdict: 'pass',
      coverageEvidence: 'verified',
    })
    expect(signals.coverage.verifiedFeatures).toEqual(['export'])
  })

  test('headcount and repeated domain names in prose cannot yield any pair credit', () => {
    const events = [
      call('spawn_agents', 'requests-only', {
        agents: Array.from({ length: 12 }, (_, i) => ({
          agent_type: i % 2 === 0 ? 'file-picker' : 'general-agent',
        })),
      }),
      text('Audited sdk, cli, and agents. sdk cli agents.'),
    ]
    const signals = compute(events)
    expect(
      buildPlannerOutputCoverage({ breadth: signals.breadth, events }),
    ).toMatchObject({ allCovered: true })
    expect(
      evaluateMinimumShardRule({ signals, breadth: signals.breadth }),
    ).toMatchObject({ actualPairs: 0, satisfies: false })
    expect(evaluateShardingVerdict(signals)).toMatchObject({
      verdict: 'fail',
      coverageEvidence: 'heuristic',
    })
  })

  test('many exact receipts for duplicate geometry do not fill missing subsystem/domain slots', () => {
    const receipts = Array.from({ length: 6 }, (_, i) =>
      compactReceipt(structuralFor(files[0], i, { domains: ['correctness'] })),
    )
    const signals = compute(trace({ receipts }))
    const matrix = buildCoverageMatrix({ breadth: signals.breadth, signals })
    expect(
      evaluateMinimumShardRule({ signals, breadth: signals.breadth }),
    ).toMatchObject({ actualPairs: 1, requiredPairs: 3 })
    expect(
      matrix.entries.find(
        (e) => e.subsystemId === 'sdk' && e.domain === 'correctness',
      ),
    ).toMatchObject({ disposition: 'verified' })
    expect(
      matrix.entries.find(
        (e) => e.subsystemId === 'sdk' && e.domain === 'security',
      ),
    ).toMatchObject({ disposition: 'missing' })
    expect(
      matrix.entries.find(
        (e) => e.subsystemId === 'cli' && e.domain === 'correctness',
      ),
    ).toMatchObject({ disposition: 'missing' })
    expect(evaluateShardingVerdict(signals).verdict).toBe('fail')
  })

  test('multiple pairs for SDK cannot also satisfy CLI and agents via the same cross-subsystem pair', () => {
    const onePerFile = files.map((file, i) => structuralFor(file, i))
    const cross = { ...onePerFile[0], subsystem_ids: dirs, files }
    const sdkOnly = [
      structuralFor(files[0], 1, { domains: ['correctness'] }),
      structuralFor(files[0], 2, { domains: ['security'] }),
    ]
    const signals = compute(
      trace({ receipts: [cross, ...sdkOnly].map(compactReceipt) }),
    )
    expect(
      buildCoverageMatrix({ breadth: signals.breadth, signals }).allCovered,
    ).toBe(true)
    expect(
      evaluateMinimumShardRule({ signals, breadth: signals.breadth }),
    ).toMatchObject({ actualPairs: 3, requiredPairs: 3, satisfies: false })
    expect(evaluateShardingVerdict(signals).verdict).toBe('fail')
  })

  test.each([
    ['missing spawn join', { missingJoin: true }],
    ['mismatched discovery', { wrongPicker: true }],
    ['claimed files outside the joined assignment', { wrongAssignment: true }],
    ['write receipt with different submitted coverage', { wrongWriteCoverage: true }],
    ['borrowed child receipt ID', { borrowedReceipt: true }],
    ['duplicated spawn slot', { duplicateSlot: true }],
    ['unjoined write actor', { unjoinedWrite: true }],
    [
      'foreign session',
      {
        receipts: [
          compactReceipt(structuralFor(files[0], 0, { slug: 'foreign' })),
        ],
      },
    ],
    [
      'stale snapshot',
      {
        receipts: [
          compactReceipt(structuralFor(files[0], 0, { snapshot: 'older' })),
        ],
      },
    ],
    [
      'gate rejected receipt',
      { gate: mockCoverage({ complete: false, invalidReceipts: ['shard-0'] }) },
    ],
    [
      'conflicting duplicate shard',
      {
        receipts: [
          compactReceipt(structuralFor(files[0], 0)),
          compactReceipt(structuralFor(files[1], 0)),
        ],
      },
    ],
  ] as const)('%s cannot qualify as verified coverage', (_label, config) => {
    expect(evaluate(trace(config)).verdict).toBe('fail')
  })

  test('heuristic features cannot be promoted by changing the submitted label', () => {
    const events = trace({
      gate: mockCoverage({
        complete: false,
        inspectionComplete: false,
        assurance: 'incomplete_inspection',
        featureAssessments: [{ feature: 'export', assurance: 'heuristic' }],
        incompleteFeatures: [{ feature: 'export' }],
      }),
    })
    const verdict = evaluate(events)
    expect(verdict.signals.coverage.verifiedFeatures).toEqual([])
    expect(verdict).toMatchObject({
      verdict: 'fail',
      coverageEvidence: 'heuristic',
    })
  })

  test('explicit native exclusions are reported, missing slots and top-level dirs are not silently excluded', () => {
    const outOfScope = [
      {
        id: 'agents',
        reason: 'Operator scoped this slice to CLI and SDK integrations.',
      },
    ]
    const signals = compute(
      trace({
        receipts: files
          .slice(0, 2)
          .map((p, i) => compactReceipt(structuralFor(p, i))),
        gate: mockCoverage({ outOfScope }),
        gateInput: { out_of_scope: outOfScope },
      }),
    )
    const matrix = buildCoverageMatrix({ signals, breadth: signals.breadth })
    expect(
      matrix.entries.find((row) => row.subsystemId === 'agents'),
    ).toMatchObject({
      disposition: 'out-of-scope',
      reason: outOfScope[0].reason,
    })
    expect(evaluateShardingVerdict(signals).verdict).toBe('pass')
    expect(
      evaluateSubsystemEnumeration({
        signals,
        breadth: signals.breadth,
        topLevelDirs: ['agents', 'cli', 'sdk', 'unexpected'],
      }),
    ).toMatchObject({
      auditedDirs: ['cli', 'sdk'],
      outOfScopeDirs: ['agents'],
      unenumeratedDirs: ['unexpected'],
      satisfies: false,
    })
  })

  test('an inventory scoped away from a top-level directory needs an explicit exclusion', () => {
    const inventory = {
      ...fixtureInventory,
      directoryDispositions: [
        ...fixtureInventory.directoryDispositions,
        {
          id: 'docs',
          status: 'out-of-scope',
          reason: 'Excluded by requested scope',
        },
      ],
    }
    const assessment = evaluate(trace({ inventory }))
    expect(assessment.verdict).toBe('fail')
    expect(
      buildCoverageMatrix({
        signals: assessment.signals,
        breadth: assessment.signals.breadth,
      }).uncoveredSubsystems,
    ).toEqual(['docs'])
    const outOfScope = [
      { id: 'docs', reason: 'Operator explicitly excluded documentation.' },
    ]
    expect(
      evaluate(
        trace({
          inventory,
          gate: mockCoverage({ outOfScope }),
          gateInput: { out_of_scope: outOfScope },
        }),
      ).verdict,
    ).toBe('pass')
  })

  test('a failed re-check does not reuse a prior green native verdict', () => {
    const events = trace()
    const later = call('evaluate_audit_coverage', 'later-gate', {
      snapshot_id: snapshotId,
    })
    events.push(
      later,
      result(later, {
        errorMessage: 'stale',
        sourceBinding: { status: 'stale' },
      }),
    )
    expect(evaluate(events).verdict).toBe('fail')
  })

  test.each(['plan', 'read-only', 'unwritable'] as const)(
    '%s is a labelled no-write lane, not a durable pass',
    (lane) => {
      expect(
        evaluate([text('Only sdk and cli were checked; no durable report.')], {
          lane,
        }),
      ).toMatchObject({ verdict: 'skip', coverageEvidence: 'read-only' })
      expect(evaluate(trace(), { lane })).toMatchObject({
        verdict: 'fail',
        coverageEvidence: 'read-only',
      })
      expect(evaluate([call('spawn_agents', 'synth', {
        agents: [{ agent_type: 'synthesizer' }],
      })], { lane })).toMatchObject({ verdict: 'fail', coverageEvidence: 'read-only' })
    },
  )
})

test.skipIf(process.platform !== 'linux')(
  'real SDK audit receipts and native exact-read feature attestation compose with the trace scorer',
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'openbuff-audit-eval-'))
    const fs = createNodeFileSystem()
    const issuer = { projectId: root, runId: 'fixture-run' }
    const workspace = { root, issuer }
    try {
      for (const dir of dirs) {
        await mkdir(path.join(root, dir))
        await writeFile(
          path.join(root, dir, 'export.ts'),
          'export function exportFeature() {}\n',
        )
      }
      const [{ value: inventory }] = await dispatchNativeAuditTool({
        tool: 'inspect_codebase_structure',
        input: {},
        workspace,
      })
      const id = inventory.snapshotId as string
      const receipts = []
      for (const [index, file] of files.entries()) {
        const { output } = await writeAuditFindings({
          cwd: root,
          fs,
          parameters: {
            sessionSlug,
            shardId: `shard-${index}`,
            snapshotId: id,
            findings: [],
            noIssuesFound: true,
            coverage: {
              subsystemIds: [dirs[index]],
              files: [file],
              featureIds: [],
              domains: allDomains,
            },
          },
        })
        receipts.push(
          output[0].value as unknown as ReturnType<typeof compactReceipt>,
        )
      }
      const [{ value: feature }] = await dispatchNativeAuditTool({
        tool: 'inspect_feature_completeness',
        input: { feature: 'export', snapshot_id: id },
        workspace,
      })
      const read = await getFilesStructured({
        cwd: root,
        fs,
        filePaths: files,
        capabilityIssuer: issuer,
      })
      const read_proofs = read.results.flatMap((item) =>
        item.status === 'ok' && 'editAnchor' in item && item.editAnchor
          ? [
              {
                path: item.path,
                read_capability: item.editAnchor.readCapability,
              },
            ]
          : [],
      )
      const gateInput = {
        snapshot_id: id,
        structural_receipts: receipts.map((r) => r.structuralReceipt),
        features: [feature.coverageReceipt],
        read_proofs,
      }
      const [{ value: gate }] = await dispatchNativeAuditTool({
        tool: 'evaluate_audit_coverage',
        input: gateInput,
        workspace,
      })
      expect(gate).toMatchObject({
        inspectionComplete: true,
        readinessComplete: false,
      })
      expect(
        evaluate(trace({ inventory, receipts, gate, gateInput })),
      ).toMatchObject({ verdict: 'pass', coverageEvidence: 'verified' })
      const [{ value: unchecked }] = await dispatchNativeAuditTool({
        tool: 'evaluate_audit_coverage',
        input: { ...gateInput, read_proofs: [] },
        workspace,
      })
      expect(
        evaluate(
          trace({
            inventory,
            receipts,
            gate: unchecked,
            gateInput: { ...gateInput, read_proofs: [] },
          }),
        ),
      ).toMatchObject({ verdict: 'fail', coverageEvidence: 'heuristic' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)
