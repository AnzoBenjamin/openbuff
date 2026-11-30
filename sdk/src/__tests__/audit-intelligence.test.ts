import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { OpenbuffClient } from '../client'
import type { AgentDefinition } from '../../../common/src/templates/initial-agents-dir/types/agent-definition'
import type { readFilesResultV1Schema } from '../../../common/src/tools/results/filesystem'
import type { AuditFindingsInput } from '../../../common/src/tools/params/tool/write-audit-findings'
import { createNodeFileSystem } from '../tools/node-filesystem'
import { getFilesStructured } from '../tools/read-files'
import {
  auditDomains,
  captureAuditSnapshot,
  evaluateAuditCoverage,
  inspectCodebaseStructure,
  inspectFeatureCompleteness,
  isIgnoredPath,
  promoteFeatureEvidence,
} from '../services/audit-intelligence'
import {
  dispatchNativeAuditTool,
  inspectCodebaseStructureTool,
  inspectFeatureCompletenessBatchTool,
  inspectFeatureCompletenessTool,
  evaluateAuditCoverageTool,
} from '../tools/audit-intelligence'
import {
  auditCoverageDomains,
  evaluateAuditCoverageParams,
} from '../../../common/src/tools/params/tool/audit-intelligence'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true })
})

function fixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-audit-'))
  roots.push(root)
  fs.mkdirSync(path.join(root, 'cli', 'commands'), { recursive: true })
  fs.mkdirSync(path.join(root, 'sdk', 'src', '__tests__'), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ scripts: { test: 'bun test' } }),
  )
  fs.writeFileSync(
    path.join(root, 'cli', 'commands', 'resume-plan.ts'),
    'export function resumePlan() { try { return "ready" } catch (error) { return error } }',
  )
  fs.writeFileSync(
    path.join(root, 'sdk', 'src', 'resume-plan.ts'),
    'export const resumePlan = () => "ready"',
  )
  fs.writeFileSync(
    path.join(root, 'sdk', 'src', '__tests__', 'resume-plan.test.ts'),
    'test("resume plan", () => {})',
  )
  fs.writeFileSync(
    path.join(root, 'README.md'),
    '# Resume plan\nUse the resume plan command.',
  )
  return root
}

function jsonValue(result: ReturnType<typeof inspectFeatureCompletenessTool>) {
  return result[0]?.type === 'json' ? result[0].value : undefined
}

async function wholeReadEvidence(root: string, files: string[]) {
  const issuer = { projectId: root, runId: 'fixture-read-run' }
  const read = await getFilesStructured({
    cwd: root,
    fs: createNodeFileSystem(),
    filePaths: files,
    capabilityIssuer: issuer,
  })
  const proofs = read.results.map((item) => {
    if (item.selector !== 'file' || item.status === 'error' || !item.editAnchor)
      throw new Error(
        `Fixture did not produce whole-read evidence for ${item.path}`,
      )
    return { path: item.path, read_capability: item.editAnchor.readCapability }
  })
  return { issuer, proofs }
}

async function capturedVerification(root: string, requested?: string[]) {
  const files = inspectCodebaseStructure(root, requested).files
  const readEvidence = await wholeReadEvidence(root, files)
  const { inventory } = captureAuditSnapshot(root, requested, [], files)
  return { inventory, readEvidence }
}

test.skipIf(process.platform === 'linux')(
  'native audit explicitly refuses unsupported platforms',
  async () => {
    const root = fixture()
    const result = await dispatchNativeAuditTool({
      tool: 'inspect_codebase_structure',
      input: {},
      workspace: { root },
    })
    expect(jsonValue(result)).toMatchObject({
      sourceBinding: { status: 'unavailable' },
      errorMessage: expect.stringContaining('Linux'),
    })
  },
)

describe.skipIf(process.platform !== 'linux')(
  'native audit intelligence',
  () => {
    test('the native audit bridge requires matching whole reads, not a verified flag', async () => {
      const root = fixture()
      const outside = 'sdk/src/other.ts'
      const oldText = 'export const resumePlan = () => "ready"'
      fs.writeFileSync(path.join(root, outside), oldText)
      const configPath = path.join(root, 'fixture-config.json')
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          defaultModel: 'fixture/model',
          indexing: { enabled: false },
          providers: {
            fixture: {
              type: 'openai-compatible',
              baseURL: 'http://127.0.0.1:1/v1',
              models: ['model'],
            },
          },
        }),
      )
      const agent: AgentDefinition = {
        id: 'audit-proof-fixture',
        displayName: 'Audit proof fixture',
        toolNames: [
          'inspect_codebase_structure',
          'inspect_feature_completeness',
          'read_files',
          'write_audit_findings',
          'evaluate_audit_coverage',
          'set_output',
        ],
        outputMode: 'structured_output',
        handleSteps: function* () {
          const inScope = 'sdk/src/resume-plan.ts'
          const outside = 'sdk/src/other.ts'
          const scope = [inScope]
          const structure = yield {
            toolName: 'inspect_codebase_structure',
            input: { scope },
          }
          const snapshot = structure.toolResult?.[0]
          if (
            snapshot?.type !== 'json' ||
            !snapshot.value ||
            typeof snapshot.value !== 'object' ||
            !('snapshotId' in snapshot.value) ||
            typeof snapshot.value.snapshotId !== 'string'
          )
            throw new Error('No audit snapshot returned')
          const snapshot_id = snapshot.value.snapshotId
          const probe = yield {
            toolName: 'inspect_feature_completeness',
            input: { snapshot_id, scope, feature: 'resume plan' },
          }
          const part = probe.toolResult?.[0]
          if (
            part?.type !== 'json' ||
            !part.value ||
            typeof part.value !== 'object' ||
            !('coverageReceipt' in part.value)
          )
            throw new Error('No feature receipt returned')
          type Coverage = Parameters<typeof evaluateAuditCoverageTool>[1]
          const findings = {
            sessionSlug: 'fixture-audit',
            shardId: 'sdk',
            snapshotId: snapshot_id,
            findings: [],
            coverage: {
              subsystemIds: ['sdk'],
              featureIds: ['resume plan'],
              files: scope,
              domains: [
                'security',
                'correctness',
                'state-mutation',
                'error-handling',
                'performance',
                'dependency-hygiene',
                'test-coverage',
                'api-contract',
              ],
            },
            noIssuesFound: true,
          } satisfies AuditFindingsInput
          const write = yield {
            toolName: 'write_audit_findings',
            input: findings,
          }
          const retry = yield {
            toolName: 'write_audit_findings',
            input: findings,
          }
          const artifact = retry.toolResult?.[0]
          if (
            artifact?.type !== 'json' ||
            !artifact.value ||
            typeof artifact.value !== 'object' ||
            !('structuralReceipt' in artifact.value)
          )
            throw new Error('No canonical retry receipt returned')
          const base: Coverage = {
            snapshot_id,
            scope,
            structural_receipts: [
              artifact.value
                .structuralReceipt as Coverage['structural_receipts'][number],
            ],
            features: [
              {
                ...(part.value.coverageReceipt as Coverage['features'][number]),
                evidence_kind: 'verified',
              },
            ],
          }
          const readless = yield {
            toolName: 'evaluate_audit_coverage',
            input: base,
          }
          const read = yield {
            toolName: 'read_files',
            input: { paths: [inScope, outside] },
          }
          const readPart = read.toolResult?.[0]
          const reads = (readPart?.type === 'json'
            ? readPart.value
            : undefined) as unknown as ReturnType<
            typeof readFilesResultV1Schema.parse
          >
          const proofs = reads.results.flatMap((item) =>
            item.selector === 'file' &&
            item.status !== 'error' &&
            item.editAnchor
              ? [
                  {
                    path: item.path,
                    read_capability: item.editAnchor.readCapability,
                  },
                ]
              : [],
          )
          if (proofs.length !== 2)
            throw new Error('Expected both native whole-read receipts')
          const wrongPath = yield {
            toolName: 'evaluate_audit_coverage',
            input: {
              ...base,
              ...{ read_proofs: [{ ...proofs[1]!, path: inScope }] },
            },
          }
          const excluded = yield {
            toolName: 'evaluate_audit_coverage',
            input: {
              ...base,
              out_of_scope: [{ id: 'sdk', reason: 'fixture exclusion' }],
              ...{ read_proofs: proofs },
            },
          }
          const verified = yield {
            toolName: 'evaluate_audit_coverage',
            input: { ...base, ...{ read_proofs: proofs } },
          }
          const inventedFeature = yield {
            toolName: 'evaluate_audit_coverage',
            input: {
              ...base,
              features: [{ ...base.features[0]!, feature: 'invented-control' }],
              ...{ read_proofs: proofs },
            },
          }
          const artifactless = yield {
            toolName: 'evaluate_audit_coverage',
            input: {
              ...base,
              structural_receipts: [
                {
                  schema_version: 1,
                  snapshot_id,
                  shard_id: 'sdk',
                  subsystem_ids: ['sdk'],
                  files: scope,
                  domains: [...findings.coverage.domains],
                },
              ],
              ...{ read_proofs: proofs },
            },
          }
          const stale = yield {
            toolName: 'evaluate_audit_coverage',
            input: {
              ...base,
              snapshot_id: 'old-snapshot',
              ...{ read_proofs: proofs },
            },
          }
          yield {
            toolName: 'set_output',
            input: {
              write: write.toolResult,
              retry: retry.toolResult,
              readless: readless.toolResult,
              wrongPath: wrongPath.toolResult,
              excluded: excluded.toolResult,
              verified: verified.toolResult,
              inventedFeature: inventedFeature.toolResult,
              artifactless: artifactless.toolResult,
              stale: stale.toolResult,
            },
          }
        },
      }
      const offlineFetch = Object.assign(
        () => {
          throw new Error('Audit fixture must stay offline')
        },
        { preconnect: globalThis.fetch.preconnect },
      )
      const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
        offlineFetch,
      )
      try {
        const result = await new OpenbuffClient({
          cwd: root,
          knowledgeFiles: {},
          userKnowledgeFiles: {},
          repositoryIntelligence: false,
          harnessStateDir: path.join(root, '.openbuff'),
          hostConfiguration: {
            environment: {
              PATH: process.env.PATH,
              OPENBUFF_PROCESS_SUPERVISION: '0',
              OPENBUFF_TELEMETRY: '0',
              DO_NOT_TRACK: '1',
            },
            platform: process.platform,
            invocationCwd: root,
            projectRoot: root,
            home: { kind: 'none' },
            globals: { kind: 'disabled' },
            selection: { kind: 'explicit', path: configPath, required: true },
            trust: { ancestorConfig: false, projectReadableRoots: false },
          },
        }).run({ agent, prompt: 'Inspect the owned fixture.' })
        expect(
          result.runOutcome?.termination,
          JSON.stringify(result.output),
        ).toBe('completed')
        expect(result.output).toMatchObject({
          type: 'structuredOutput',
          value: {
            readless: [
              {
                value: {
                  inspectionComplete: false,
                  incompleteFeatures: [{ reason: 'unverified_evidence' }],
                },
              },
            ],
            wrongPath: [{ value: { inspectionComplete: false } }],
            excluded: [
              {
                value: {
                  inspectionComplete: false,
                  incompleteFeatures: [
                    { reason: 'incomplete_source_evidence' },
                  ],
                },
              },
            ],
            verified: [
              {
                value: {
                  inspectionComplete: true,
                  readinessComplete: false,
                  featureAssessments: [{ assurance: 'source_inspection' }],
                },
              },
            ],
            inventedFeature: [
              {
                value: {
                  inspectionComplete: false,
                  incompleteFeatures: [
                    { reason: 'unverified_feature_receipt' },
                  ],
                },
              },
            ],
            artifactless: [
              {
                value: { inspectionComplete: false, invalidReceipts: ['sdk'] },
              },
            ],
            stale: [{ value: { sourceBinding: { status: 'stale' } } }],
          },
        })
        if (result.output.type !== 'structuredOutput' || !result.output.value)
          throw new Error('Missing trace')
        expect(result.output.value.retry).toEqual(result.output.value.write)
        expect(fetchSpy).not.toHaveBeenCalled()
      } finally {
        fetchSpy.mockRestore()
      }
    })
    test('attests link text but excludes both confined and neighboring link content', () => {
      const root = fixture()
      const neighbor = fixture()
      fs.writeFileSync(path.join(root, 'debug.log'), 'mapleread error')
      fs.writeFileSync(path.join(neighbor, 'data.txt'), 'mapleread error')
      fs.symlinkSync('../debug.log', path.join(root, 'cli/inside.ts'))
      fs.symlinkSync(
        path.join(neighbor, 'data.txt'),
        path.join(root, 'cli/outside.ts'),
      )
      fs.symlinkSync(path.join(neighbor, 'sdk'), path.join(root, 'mirror'))
      fs.symlinkSync('../debug.log', path.join(root, 'cli/mapleread.ts'))
      fs.writeFileSync(path.join(root, 'cli/control.ts'), 'mapleread error')
      const inventory = inspectCodebaseStructure(root)
      expect(inventory.files).toContain('cli/inside.ts')
      expect(inventory.files).toContain('cli/outside.ts')
      expect(inventory.files).toContain('cli/mapleread.ts')
      expect(inventory.files).toContain('mirror')
      expect(inventory.files.some((file) => file.startsWith('mirror/'))).toBe(
        false,
      )

      fs.writeFileSync(path.join(neighbor, 'data.txt'), 'mapleread retry')
      expect(inspectCodebaseStructure(root).snapshotId).toBe(
        inventory.snapshotId,
      )
      expect(
        jsonValue(
          inspectFeatureCompletenessTool(root, {
            snapshot_id: inventory.snapshotId,
            feature: 'mapleread',
          }),
        ),
      ).toMatchObject({
        evidence: {
          implementation: ['cli/control.ts'],
          consumers: ['cli/control.ts'],
          failureStates: ['cli/control.ts'],
        },
      })
    })

    test('a directory replaced with a link no longer supplies source files', () => {
      const root = fixture()
      const neighbor = fixture()
      const before = inspectCodebaseStructure(root, ['sdk'])
      fs.rmSync(path.join(root, 'sdk'), { recursive: true })
      fs.symlinkSync(path.join(neighbor, 'sdk'), path.join(root, 'sdk'))
      const after = inspectCodebaseStructure(root, ['sdk'])
      expect(after.files).toEqual(['sdk'])
      expect(
        jsonValue(
          inspectFeatureCompletenessTool(root, {
            snapshot_id: before.snapshotId,
            scope: ['sdk'],
            feature: 'resume plan',
          }),
        ),
      ).toMatchObject({ sourceBinding: { status: 'stale' } })
      expect(
        inspectFeatureCompleteness(root, 'resume plan', after).evidence
          .implementation,
      ).toEqual([])
    })

    test('preserves v2 framing, byte order, and exact scope membership', () => {
      const root = fixture()
      const dir = path.join(root, 'release')
      fs.mkdirSync(dir)
      fs.writeFileSync(path.join(dir, 'z'), Buffer.from([0, 255, 8]))
      fs.writeFileSync(path.join(dir, 'A'), '')
      fs.symlinkSync('z', path.join(dir, 'a'))
      const inventory = inspectCodebaseStructure(root, ['release/'])
      expect(inventory.files).toEqual(['release/A', 'release/a', 'release/z'])
      const expected = createHash('sha256').update(
        'openbuff-source-snapshot-v2\n',
      )
      for (const file of inventory.files) {
        const absolute = path.join(root, file)
        const stat = fs.lstatSync(absolute)
        const link = stat.isSymbolicLink()
        const bytes = link
          ? fs.readlinkSync(absolute, { encoding: 'buffer' })
          : fs.readFileSync(absolute)
        expected.update(
          JSON.stringify([
            file,
            String(stat.mode),
            link ? 'link' : 'file',
            createHash('sha256').update(bytes).digest('hex'),
          ]) + '\n',
        )
      }
      expect(inventory.snapshotId).toBe(expected.digest('hex'))
    })

    test('hashes oversized sources but does not classify their contents', () => {
      const root = fixture()
      const body = 'mapleread error' + ' '.repeat(260_000)
      fs.writeFileSync(path.join(root, 'cli/large.ts'), body)
      fs.writeFileSync(path.join(root, 'cli/mapleread.ts'), body)
      const inventory = inspectCodebaseStructure(root, ['cli'])
      expect(
        inspectFeatureCompleteness(root, 'mapleread', inventory).evidence,
      ).toMatchObject({
        implementation: ['cli/mapleread.ts'],
        failureStates: [],
      })
      expect(inventory.files).toContain('cli/large.ts')
    })

    test('refuses an observed parent directory replacement during a capture', () => {
      const root = fixture()
      const directory = path.join(root, 'sdk/src')
      const inventory = inspectCodebaseStructure(root)
      const original = fs.readdirSync.bind(fs)
      let replaced = false
      const list = spyOn(fs, 'readdirSync').mockImplementation(((
        ...args: Parameters<typeof fs.readdirSync>
      ) => {
        if (!replaced && fs.realpathSync(args[0]) === directory) {
          replaced = true
          fs.renameSync(directory, `${directory}-prior`)
          fs.mkdirSync(directory)
          fs.writeFileSync(
            path.join(directory, 'resume-plan.ts'),
            'mapleread error',
          )
        }
        return original(...args)
      }) as typeof fs.readdirSync)
      try {
        const value = jsonValue(
          inspectFeatureCompletenessTool(root, {
            snapshot_id: inventory.snapshotId,
            feature: 'mapleread',
          }),
        )
        expect(replaced).toBe(true)
        expect(value).toMatchObject({
          sourceBinding: { status: 'unavailable' },
        })
        expect(value).not.toHaveProperty('coverageReceipt')
      } finally {
        list.mockRestore()
      }
    })

    test('refuses a directly supplied stale or foreign-root inventory', () => {
      const root = fixture()
      const neighbor = fixture()
      const inventory = inspectCodebaseStructure(root)
      expect(inspectCodebaseStructure(neighbor).snapshotId).toBe(
        inventory.snapshotId,
      )
      expect(() =>
        inspectFeatureCompleteness(neighbor, 'resume plan', inventory),
      ).toThrow(/root/i)
      fs.writeFileSync(
        path.join(root, 'sdk/src/resume-plan.ts'),
        'export const mapleRead = () => "ready"',
      )
      expect(() =>
        inspectFeatureCompleteness(root, 'mapleread', inventory),
      ).toThrow(/stale/i)
    })

    test('uses one asynchronous byte pass for a large same-subsystem feature batch', async () => {
      const root = fixture()
      const count = 1200
      for (let i = 0; i < count; i++) {
        fs.writeFileSync(
          path.join(root, `sdk/src/unit-${i}.ts`),
          'mapleread retry',
        )
      }
      const inventory = inspectCodebaseStructure(root, ['sdk'])
      expect(inventory.subsystems).toEqual([
        {
          id: 'sdk',
          files: count + 2,
          sourceFiles: count + 2,
          tests: 1,
          docs: 0,
        },
      ])
      const read = spyOn(fs, 'read')
      const syncRead = spyOn(fs, 'readSync')
      const extraRead = spyOn(fs, 'readFileSync')
      const start = performance.now()
      let yielded = false
      const tick = new Promise<void>((resolve) =>
        setImmediate(() => {
          yielded = true
          resolve()
        }),
      )
      try {
        const value = jsonValue(
          await inspectFeatureCompletenessBatchTool(root, {
            features: ['mapleread', 'retry'],
            scope: ['sdk'],
            snapshot_id: inventory.snapshotId,
          }),
        )
        const records = value?.records as Array<{
          evidence: { implementation: string[]; failureStates: string[] }
        }>
        expect(records).toHaveLength(2)
        for (const { evidence } of records) {
          expect(evidence.implementation).toHaveLength(count)
          expect(evidence.failureStates).toHaveLength(count)
        }
        expect(yielded).toBe(true)
        const eofChecks = read.mock.calls.filter(
          (call: readonly unknown[]) => call[3] === 1,
        ).length
        const dataReads = read.mock.calls.length - eofChecks
        const extraReads =
          syncRead.mock.calls.length + extraRead.mock.calls.length
        console.info(
          `audit ${inventory.files.length} files: ${dataReads} byte reads, ${eofChecks} EOF checks, ${extraReads} follow-up reads, ${(performance.now() - start).toFixed(1)} ms`,
        )
        expect(dataReads).toBe(count + 2)
        expect(eofChecks).toBe(count + 2)
        expect(extraReads).toBe(0)
      } finally {
        await tick
        extraRead.mockRestore()
        syncRead.mockRestore()
        read.mockRestore()
      }
    })

    test('batches feature checks on one fresh pass and rejects a same-size changed basis', async () => {
      const root = fixture()
      const file = path.join(root, 'sdk/src/resume-plan.ts')
      fs.writeFileSync(file, 'mapleread retry')
      inspectCodebaseStructureTool(root, ['sdk/src/resume-plan.ts'])
      const inventory = inspectCodebaseStructure(root, [
        'sdk/src/resume-plan.ts',
      ])
      const read = spyOn(fs, 'read')
      try {
        const input = {
          snapshot_id: inventory.snapshotId,
          features: ['mapleread', 'retry'],
        }
        const batch = await inspectFeatureCompletenessBatchTool(root, input)
        expect(batch[0]).toMatchObject({
          type: 'json',
          value: {
            records: [
              {
                coverageReceipt: {
                  snapshot_id: inventory.snapshotId,
                  feature: 'mapleread',
                  evidence: { failure_states: ['sdk/src/resume-plan.ts'] },
                },
              },
              {
                coverageReceipt: {
                  snapshot_id: inventory.snapshotId,
                  feature: 'retry',
                },
              },
            ],
          },
        })
        expect(read).toHaveBeenCalledTimes(2) // one file body plus EOF for both features
        fs.writeFileSync(file, 'mapleread error')
        const stale = await inspectFeatureCompletenessBatchTool(root, input)
        expect(stale[0]).toMatchObject({
          type: 'json',
          value: { sourceBinding: { status: 'stale' } },
        })
        expect(stale[0]).not.toHaveProperty('value.records')
        expect(read).toHaveBeenCalledTimes(4)
      } finally {
        read.mockRestore()
      }
    })

    test('aborts a batch during a large source read and closes the opened descriptors', async () => {
      const root = fixture()
      fs.writeFileSync(path.join(root, 'sdk/large.ts'), 'a'.repeat(2_000_000))
      const inventory = inspectCodebaseStructure(root, ['sdk/large.ts'])
      const input = {
        snapshot_id: inventory.snapshotId,
        scope: inventory.scope,
        features: ['resume plan', 'retry'],
      }
      const controller = new AbortController()
      const opened = spyOn(fs, 'openSync')
      const closed = spyOn(fs, 'closeSync')
      const read = spyOn(fs, 'read')
      const start = performance.now()
      try {
        let finished = false
        const pending = inspectFeatureCompletenessBatchTool(
          root,
          input,
          controller.signal,
        ).finally(() => {
          finished = true
        })
        // Cancel once a real asynchronous read is issued (no timing threshold).
        while (!finished && read.mock.calls.length === 0)
          await new Promise<void>((resolve) => setImmediate(resolve))
        expect(finished).toBe(false)
        controller.abort()
        const result = await pending
        expect(result[0]).toMatchObject({
          type: 'json',
          value: { sourceBinding: { status: 'cancelled' } },
        })
        expect(result[0]).not.toHaveProperty('value.records')
        expect(read.mock.calls.length).toBeLessThan(
          Math.ceil(2_000_000 / 65_536),
        )
        expect(closed.mock.calls.length).toBe(opened.mock.calls.length)
        console.info(
          `audit cancelled after ${read.mock.calls.length} chunk reads in ${(performance.now() - start).toFixed(1)} ms`,
        )
        const issuedReads = read.mock.calls.length
        const issuedOpens = opened.mock.calls.length
        const preCancelled = await inspectFeatureCompletenessBatchTool(
          root,
          input,
          controller.signal,
        )
        expect(preCancelled[0]).toMatchObject({
          type: 'json',
          value: { sourceBinding: { status: 'cancelled' } },
        })
        expect(read.mock.calls.length).toBe(issuedReads)
        expect(opened.mock.calls.length).toBe(issuedOpens)
      } finally {
        read.mockRestore()
        opened.mockRestore()
        closed.mockRestore()
      }
    })
    test('refuses a workspace reached through a symlinked ancestor before reading source bytes', async () => {
      const parent = fixture()
      const other = fixture()
      const actual = path.join(other, 'sdk', 'src')
      const alias = path.join(parent, 'alias')
      fs.symlinkSync(path.join(other, 'sdk'), alias)
      expect(fs.realpathSync(path.join(alias, 'src'))).toBe(actual)
      const read = spyOn(fs, 'read')
      try {
        const value = jsonValue(
          await dispatchNativeAuditTool({
            tool: 'inspect_codebase_structure',
            workspace: { root: path.join(alias, 'src') },
            input: {},
          }),
        )
        expect(value).toMatchObject({
          sourceBinding: { status: 'unavailable' },
        })
        expect(value).not.toHaveProperty('files')
        expect(read).not.toHaveBeenCalled()
      } finally {
        read.mockRestore()
      }
    })

    test('yields before reading a large directory and settles cancellation without late source I/O', async () => {
      const root = fixture()
      for (let i = 0; i < 384; i++)
        fs.writeFileSync(path.join(root, 'sdk', `fixture-${i}.ts`), '')
      const syncList = spyOn(fs, 'readdirSync')
      const asyncList = spyOn(fs.promises, 'readdir')
      const read = spyOn(fs, 'read')
      const opened = spyOn(fs, 'openSync')
      const closed = spyOn(fs, 'closeSync')
      const abort = new AbortController()
      try {
        const start = performance.now()
        const pending = dispatchNativeAuditTool({
          tool: 'inspect_codebase_structure',
          workspace: { root },
          input: { scope: ['sdk'] },
          signal: abort.signal,
        })
        abort.abort()
        const value = jsonValue(await pending)
        expect(value).toMatchObject({ sourceBinding: { status: 'cancelled' } })
        expect(syncList).not.toHaveBeenCalled()
        expect(asyncList).toHaveBeenCalledTimes(1)
        expect(read).not.toHaveBeenCalled()
        expect(opened.mock.calls.length).toBe(closed.mock.calls.length)
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(read).not.toHaveBeenCalled()
        console.info(
          `audit directory cancellation settled in ${(performance.now() - start).toFixed(1)} ms`,
        )
      } finally {
        syncList.mockRestore()
        asyncList.mockRestore()
        read.mockRestore()
        opened.mockRestore()
        closed.mockRestore()
      }
    })

    test('creates a snapshot-bound structural and capability inventory', () => {
      const inventory = inspectCodebaseStructure(fixture())
      expect(inventory.snapshotId).toHaveLength(64)
      expect(inventory.subsystems.map((item) => item.id)).toContain('cli')
      expect(inventory.commands).toContain('cli/commands/resume-plan.ts')
      expect(inventory.capabilityPacket.languages).toContain('typescript')
    })

    test('keeps SDK and tool-schema audit domains aligned', () => {
      expect(auditDomains).toEqual(auditCoverageDomains)
    })

    test('returns a snapshot-bound feature coverage receipt', () => {
      const root = fixture()
      const inventory = inspectCodebaseStructure(root)
      const result = inspectFeatureCompletenessTool(root, {
        feature: 'resume plan',
        snapshot_id: inventory.snapshotId,
      })
      const value = result[0]?.type === 'json' ? result[0].value : undefined
      expect(value).toMatchObject({
        coverageReceipt: {
          schema_version: 1,
          snapshot_id: inventory.snapshotId,
          feature: 'resume plan',
          evidence_kind: 'heuristic',
        },
      })
    })

    test('evaluates vertical feature evidence and blocks uncovered structure', () => {
      const root = fixture()
      const inventory = inspectCodebaseStructure(root)
      const feature = inspectFeatureCompleteness(root, 'resume plan', inventory)
      expect(feature.evidence.implementation.length).toBeGreaterThan(0)
      const blocked = evaluateAuditCoverage({
        inventory,
        structuralReceipts: [
          {
            schemaVersion: 1,
            snapshotId: inventory.snapshotId,
            shardId: 'cli-shard',
            subsystemIds: ['cli'],
            files: ['cli/commands/resume-plan.ts'],
            domains: [...auditDomains],
          },
        ],
        featureRecords: [feature],
      })
      expect(blocked.complete).toBe(false)
      expect(blocked.uncoveredSubsystems).toContain('sdk')
      expect(blocked.incompleteFeatures).toHaveLength(1)
    })

    test('rejects string attestations and an empty feature inventory', () => {
      expect(
        evaluateAuditCoverageParams.inputSchema.safeParse({
          snapshot_id: 'x',
          structural_receipts: ['cli'],
          features: [],
        }).success,
      ).toBe(false)
      const inventory = inspectCodebaseStructure(fixture())
      const receipts = inventory.subsystems.map((subsystem) => ({
        schemaVersion: 1 as const,
        snapshotId: inventory.snapshotId,
        shardId: `${subsystem.id}-shard`,
        subsystemIds: [subsystem.id],
        files: inventory.files.filter(
          (file) =>
            (file.includes('/') ? file.split('/')[0] : '.') === subsystem.id,
        ),
        domains: [...auditDomains],
      }))
      expect(
        evaluateAuditCoverage({
          inventory,
          structuralReceipts: receipts,
          featureRecords: [],
        }).complete,
      ).toBe(false)
    })

    test('normalizes composable audit receipts and keeps heuristic evidence incomplete', () => {
      const parsed = evaluateAuditCoverageParams.inputSchema.safeParse({
        snapshotId: 'snapshot-1',
        structuralReceipts: [
          {
            schemaVersion: 1,
            snapshotId: 'snapshot-1',
            shardId: 'server-shard',
            subsystemIds: ['server'],
            files: ['server/src/index.ts'],
            domains: ['correctness', 'api-abi'],
          },
        ],
        featureReceipts: [
          {
            schemaVersion: 1,
            snapshotId: 'snapshot-1',
            feature: 'review flow',
            evidenceKind: 'heuristic',
            evidence: {
              entrypoints: ['server/src/index.ts'],
              implementation: ['server/src/reviewer.ts'],
              consumers: ['server/src/index.ts'],
              tests: ['server/src/reviewer.test.ts'],
              docs: ['README.md'],
              failureStates: ['server/src/reviewer.ts'],
            },
          },
        ],
      })
      expect(parsed.success).toBe(true)
      if (!parsed.success) return
      expect(parsed.data.structural_receipts[0]).toMatchObject({
        schema_version: 1,
        snapshot_id: 'snapshot-1',
        shard_id: 'server-shard',
        subsystem_ids: ['server'],
        domains: ['correctness', 'api-contract'],
      })
      expect(parsed.data.features[0]).toMatchObject({
        schema_version: 1,
        snapshot_id: 'snapshot-1',
        evidence_kind: 'heuristic',
        evidence: { failure_states: ['server/src/reviewer.ts'] },
      })
    })

    test('rejects receipts that do not carry their own snapshot identity', () => {
      const parsed = evaluateAuditCoverageParams.inputSchema.safeParse({
        snapshot_id: 'snapshot-1',
        structural_receipts: [
          {
            schema_version: 1,
            shard_id: 'server-shard',
            subsystem_ids: ['server'],
            files: ['server/src/index.ts'],
            domains: ['correctness'],
          },
        ],
        features: [
          {
            schema_version: 1,
            feature: 'review flow',
            evidence_kind: 'heuristic',
            evidence: {
              entrypoints: [],
              implementation: [],
              consumers: [],
              tests: [],
              docs: [],
              failure_states: [],
            },
          },
        ],
      })

      expect(parsed.success).toBe(false)
    })

    test('requires snapshot-bound files, all domains, and verified feature evidence', async () => {
      const { inventory, readEvidence } = await capturedVerification(fixture())
      const feature = inspectFeatureCompleteness(
        inventory.root,
        'resume plan',
        inventory,
      )
      const receipts = inventory.subsystems.map((subsystem) => ({
        schemaVersion: 1 as const,
        snapshotId: inventory.snapshotId,
        shardId: `${subsystem.id}-shard`,
        subsystemIds: [subsystem.id],
        files: inventory.files.filter(
          (file) =>
            (file.includes('/') ? file.split('/')[0] : '.') === subsystem.id,
        ),
        domains: [...auditDomains],
      }))
      expect(
        evaluateAuditCoverage({
          inventory,
          structuralReceipts: receipts,
          featureRecords: [feature],
        }).complete,
      ).toBe(false)
      const verified = {
        ...feature,
        evidenceKind: 'verified' as const,
        status: 'complete' as const,
        missing: [],
        evidence: {
          entrypoints: ['cli/commands/resume-plan.ts'],
          implementation: ['sdk/src/resume-plan.ts'],
          consumers: ['cli/commands/resume-plan.ts'],
          tests: ['sdk/src/__tests__/resume-plan.test.ts'],
          docs: ['README.md'],
          failureStates: ['cli/commands/resume-plan.ts'],
        },
      }
      expect(
        evaluateAuditCoverage({
          inventory,
          structuralReceipts: receipts,
          featureRecords: [verified],
        }).complete,
      ).toBe(false)
      expect(
        evaluateAuditCoverage({
          inventory,
          structuralReceipts: receipts,
          featureRecords: [verified],
          readEvidence,
        }).complete,
      ).toBe(false)
      expect(
        evaluateAuditCoverage({
          inventory,
          structuralReceipts: receipts,
          featureRecords: [feature],
          readEvidence,
        }).complete,
      ).toBe(true)
      expect(
        evaluateAuditCoverage({
          inventory,
          structuralReceipts: [
            { ...receipts[0]!, snapshotId: 'stale' },
            ...receipts.slice(1),
          ],
          featureRecords: [verified],
          readEvidence,
        }).complete,
      ).toBe(false)
    })

    test('excludes live-state paths from the snapshot', () => {
      const root = fixture()
      // cli/commands/extra.ts is an inventoried (non-ignored) path, so it must be
      // written before the first snapshot; only live-state churn may happen
      // between the two snapshots for the id-stability assertion below.
      fs.writeFileSync(
        path.join(root, 'cli', 'commands', 'extra.ts'),
        'export const extra = 1',
      )
      const before = inspectCodebaseStructure(root)
      expect(isIgnoredPath('.openbuff/memory/x.sqlite-wal')).toBe(true)
      expect(isIgnoredPath('.agents/sessions/slug/findings/f.md')).toBe(true)
      expect(isIgnoredPath('.agents/config.json')).toBe(false)
      expect(isIgnoredPath('tmp.log')).toBe(true)
      expect(isIgnoredPath('state.sqlite-shm')).toBe(true)
      expect(isIgnoredPath('cli/commands/extra.ts')).toBe(false)
      fs.mkdirSync(path.join(root, '.openbuff', 'memory'), { recursive: true })
      fs.writeFileSync(
        path.join(root, '.openbuff', 'memory', 'x.sqlite-wal'),
        '',
      )
      fs.mkdirSync(path.join(root, '.codebuff-index'), { recursive: true })
      fs.writeFileSync(
        path.join(root, '.codebuff-index', 'metadata.json.tmp'),
        '',
      )
      fs.mkdirSync(path.join(root, 'debug'), { recursive: true })
      fs.writeFileSync(path.join(root, 'debug', 'log.jsonl'), '')
      fs.mkdirSync(path.join(root, '.agents', 'sessions', 'slug', 'findings'), {
        recursive: true,
      })
      fs.writeFileSync(
        path.join(root, '.agents', 'sessions', 'slug', 'findings', 'f.md'),
        '',
      )
      fs.writeFileSync(path.join(root, 'tmp.log'), '')
      const after = inspectCodebaseStructure(root)
      expect(after.snapshotId).toBe(before.snapshotId)
      expect(after.files).not.toContain('.openbuff/memory/x.sqlite-wal')
      expect(after.files).not.toContain('.codebuff-index/metadata.json.tmp')
      expect(after.files).not.toContain('debug/log.jsonl')
      expect(after.files).not.toContain('.agents/sessions/slug/findings/f.md')
      expect(after.files).not.toContain('tmp.log')
      expect(after.files).toContain('cli/commands/extra.ts')
    })

    test('probes survive live-state churn between calls with a cached inventory', () => {
      const root = fixture()
      const inventory = inspectCodebaseStructure(root)
      const first = inspectFeatureCompletenessTool(root, {
        feature: 'resume plan',
        snapshot_id: inventory.snapshotId,
      })
      const firstValue = first[0]?.type === 'json' ? first[0].value : undefined
      expect(firstValue).toMatchObject({
        coverageReceipt: { snapshot_id: inventory.snapshotId },
      })
      fs.mkdirSync(path.join(root, '.agents', 'sessions', 'x', 'findings'), {
        recursive: true,
      })
      fs.writeFileSync(
        path.join(root, '.agents', 'sessions', 'x', 'findings', 'y.md'),
        'resume plan scratchpad',
      )
      const second = inspectFeatureCompletenessTool(root, {
        feature: 'resume plan',
        snapshot_id: inventory.snapshotId,
      })
      const secondValue =
        second[0]?.type === 'json' ? second[0].value : undefined
      expect(secondValue).not.toHaveProperty('errorMessage')
      expect(secondValue).toMatchObject({
        coverageReceipt: { snapshot_id: inventory.snapshotId },
      })
    })

    test('evaluate_audit_coverage validates receipts against the stored inventory after findings writes', async () => {
      const root = fixture()
      const { inventory, readEvidence } = await capturedVerification(root)
      fs.mkdirSync(
        path.join(root, '.agents', 'sessions', 'after', 'findings'),
        {
          recursive: true,
        },
      )
      fs.writeFileSync(
        path.join(root, '.agents', 'sessions', 'after', 'findings', 'notes.md'),
        'resume plan notes',
      )
      const feature = inspectFeatureCompleteness(root, 'resume plan', inventory)
      const promotion = promoteFeatureEvidence(feature, inventory, readEvidence)
      expect(promotion.verified).toBe(true)
      const receipts = inventory.subsystems.map((subsystem) => ({
        schemaVersion: 1 as const,
        snapshotId: inventory.snapshotId,
        shardId: `${subsystem.id}-shard`,
        subsystemIds: [subsystem.id],
        files: inventory.files.filter(
          (file) =>
            (file.includes('/') ? file.split('/')[0] : '.') === subsystem.id,
        ),
        domains: [...auditDomains],
      }))
      expect(
        evaluateAuditCoverage({
          inventory,
          structuralReceipts: receipts,
          featureRecords: [promotion.record],
          readEvidence,
        }).complete,
      ).toBe(true)
    })

    test('full source identity changes for equal-length mutations after 256KB', () => {
      const root = fixture()
      fs.writeFileSync(
        path.join(root, 'sdk', 'src', 'big.ts'),
        'x'.repeat(300_000),
      )
      const before = inspectCodebaseStructure(root)
      expect(before.files).toContain('sdk/src/big.ts')
      expect(before.snapshotId).toHaveLength(64)
      fs.writeFileSync(
        path.join(root, 'sdk', 'src', 'big.ts'),
        `${'x'.repeat(256_000)}y${'x'.repeat(43_999)}`,
      )
      const after = inspectCodebaseStructure(root)
      expect(after.snapshotId).not.toBe(before.snapshotId)
    })

    test('promoteFeatureEvidence flips to verified only with full native attestation', async () => {
      const { inventory, readEvidence } = await capturedVerification(fixture())
      const record = inspectFeatureCompleteness(
        inventory.root,
        'resume plan',
        inventory,
      )
      const attested = [...new Set(Object.values(record.evidence).flat())]
      expect(promoteFeatureEvidence(record, inventory, attested).verified).toBe(
        false,
      )
      const promoted = promoteFeatureEvidence(record, inventory, readEvidence)
      expect(promoted.verified).toBe(true)
      expect(promoted.unattested).toEqual([])
      expect(promoted.record).toMatchObject({
        evidenceKind: 'verified',
        inspectionStatus: 'complete',
        status: record.status,
        maturity: 'unknown',
        missing: record.missing,
      })
      const rejected = promoteFeatureEvidence(record, inventory, {
        ...readEvidence,
        proofs: readEvidence.proofs.filter(
          (proof) => proof.path !== 'README.md',
        ),
      })
      expect(rejected.verified).toBe(false)
      expect(rejected.record.evidenceKind).toBe('heuristic')
      expect(rejected.unattested).toEqual(['README.md'])
    })

    test('rejects whole-read receipts from another issuer, line views, and an equal-size rewrite', async () => {
      const root = fixture()
      const file = 'sdk/src/resume-plan.ts'
      const { inventory, readEvidence } = await capturedVerification(root, [
        file,
      ])
      const record = inspectFeatureCompleteness(root, 'resume plan', inventory)
      expect(
        promoteFeatureEvidence(record, inventory, readEvidence).verified,
      ).toBe(true)
      expect(
        promoteFeatureEvidence(record, inventory, {
          ...readEvidence,
          issuer: { ...readEvidence.issuer, runId: 'foreign-run' },
        }).verified,
      ).toBe(false)
      expect(
        promoteFeatureEvidence(record, structuredClone(inventory), readEvidence)
          .verified,
      ).toBe(false)
      const range = await getFilesStructured({
        cwd: root,
        fs: createNodeFileSystem(),
        filePaths: [],
        ranges: [{ path: file, startLine: 1, endLine: 1 }],
        capabilityIssuer: readEvidence.issuer,
      })
      const item = range.results[0]
      if (
        !item ||
        item.selector !== 'range' ||
        item.status === 'error' ||
        !item.editAnchor
      )
        throw new Error('Expected a genuine range read receipt')
      expect(
        promoteFeatureEvidence(record, inventory, {
          issuer: readEvidence.issuer,
          proofs: [
            { path: file, read_capability: item.editAnchor.readCapability },
          ],
        }).verified,
      ).toBe(false)
      fs.writeFileSync(
        path.join(root, file),
        'export const resumePlan = () => "later"',
      )
      const updated = captureAuditSnapshot(root, [file], [], [file]).inventory
      expect(updated.snapshotId).not.toBe(inventory.snapshotId)
      const updatedRecord = inspectFeatureCompleteness(
        root,
        'resume plan',
        updated,
      )
      expect(
        promoteFeatureEvidence(updatedRecord, updated, readEvidence),
      ).toMatchObject({ verified: false, unattested: [file] })
    })

    test('cached tools reattest source bytes and retain findings-only snapshot stability', () => {
      const root = fixture()
      const inventory = inspectCodebaseStructure(root)
      inspectCodebaseStructureTool(root)
      fs.writeFileSync(
        path.join(root, 'sdk/src/resume-plan.ts'),
        'export const resumePlan = () => "changed"',
      )
      const stale = inspectFeatureCompletenessTool(root, {
        snapshot_id: inventory.snapshotId,
        feature: 'resume plan',
      })
      const value = stale[0]?.type === 'json' ? stale[0].value : undefined
      expect(value).toMatchObject({
        sourceBinding: {
          status: 'stale',
          expectedSnapshotId: inventory.snapshotId,
        },
      })
      expect(value).toHaveProperty('errorMessage')
    })

    test('release source membership and full tail bytes participate in attestation', () => {
      const root = fixture()
      fs.mkdirSync(path.join(root, 'release'))
      fs.mkdirSync(path.join(root, 'empty-directory'))
      fs.writeFileSync(
        path.join(root, 'release/publish.ts'),
        'x'.repeat(300_000),
      )
      fs.writeFileSync(
        path.join(root, 'release/openbuff.exe'),
        'generated binary',
      )
      const before = inspectCodebaseStructure(root)
      expect(before.sourceBinding?.shippedSourceFiles).toContain(
        'release/publish.ts',
      )
      // Release membership is conservative; file extensions cannot certify that
      // an executable or an unfamiliar language file contains no shipped source.
      expect(before.files).toContain('release/openbuff.exe')
      expect(before.directoryDispositions).toContainEqual({
        id: 'empty-directory',
        status: 'empty',
        reason: 'No included source files',
      })
      fs.writeFileSync(
        path.join(root, 'release/publish.ts'),
        'x'.repeat(299_999) + 'y',
      )
      expect(inspectCodebaseStructure(root).snapshotId).not.toBe(
        before.snapshotId,
      )
    })

    test.each(['build/release/tool.ts', 'release/debug/tool.ts'])(
      'attests nested shipped source and invalidates cached consumers: %s',
      (file) => {
        const root = fixture()
        const absolute = path.join(root, file)
        fs.mkdirSync(path.dirname(absolute), { recursive: true })
        fs.writeFileSync(absolute, 'export const value = 1')
        const before = inspectCodebaseStructure(root)
        inspectCodebaseStructureTool(root)
        expect(before.sourceBinding?.shippedSourceFiles).toContain(file)
        fs.writeFileSync(absolute, 'export const value = 2')
        expect(inspectCodebaseStructure(root).snapshotId).not.toBe(
          before.snapshotId,
        )
        expect(
          inspectFeatureCompletenessTool(root, {
            feature: 'resume plan',
            snapshot_id: before.snapshotId,
          })[0],
        ).toMatchObject({
          type: 'json',
          value: { sourceBinding: { status: 'stale' } },
        })
      },
    )

    test('nested shipped discovery still excludes live state and dependencies', () => {
      const root = fixture()
      for (const file of [
        'build/cache/generated.ts',
        'release/debug/run.log',
        'release/node_modules/dependency.ts',
        'debug/release/live.ts',
      ]) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
        fs.writeFileSync(path.join(root, file), 'excluded')
      }
      fs.mkdirSync(path.join(root, 'build/cache/release'), { recursive: true })
      fs.writeFileSync(
        path.join(root, 'build/cache/release/source.ts'),
        'included',
      )
      const inventory = inspectCodebaseStructure(root)
      expect(inventory.sourceBinding?.shippedSourceFiles).toContain(
        'build/cache/release/source.ts',
      )
      for (const file of [
        'build/cache/generated.ts',
        'release/debug/run.log',
        'release/node_modules/dependency.ts',
        'debug/release/live.ts',
      ])
        expect(inventory.files).not.toContain(file)
    })

    test('attests extensionless release scripts and unfamiliar source extensions', () => {
      const root = fixture()
      fs.mkdirSync(path.join(root, 'release', 'tools'), { recursive: true })
      fs.mkdirSync(path.join(root, 'bin'))
      for (const file of [
        'release/tools/bootstrap',
        'bin/openbuff',
        'release/tools/worker.hpp',
      ]) {
        fs.writeFileSync(path.join(root, file), '#!/bin/sh\nprintf "one"\n')
        const before = inspectCodebaseStructure(root)
        expect(before.sourceBinding?.shippedSourceFiles).toContain(file)
        fs.writeFileSync(path.join(root, file), '#!/bin/sh\nprintf "two"\n')
        expect(inspectCodebaseStructure(root).snapshotId).not.toBe(
          before.snapshotId,
        )
      }
    })

    test('symlink retargets invalidate a cached shipped-source snapshot', () => {
      const root = fixture()
      fs.mkdirSync(path.join(root, 'release', 'tools'), { recursive: true })
      fs.writeFileSync(
        path.join(root, 'release', 'tools', 'a.ts'),
        'export const a = 1\n',
      )
      fs.writeFileSync(
        path.join(root, 'release', 'tools', 'b.ts'),
        'export const b = 1\n',
      )
      const link = path.join(root, 'release', 'tools', 'link.ts')
      fs.symlinkSync('a.ts', link)
      const before = inspectCodebaseStructure(root)
      inspectCodebaseStructureTool(root)
      expect(before.sourceBinding?.shippedSourceFiles).toContain(
        'release/tools/link.ts',
      )
      fs.unlinkSync(link)
      fs.symlinkSync('b.ts', link)
      expect(inspectCodebaseStructure(root).snapshotId).not.toBe(
        before.snapshotId,
      )
      expect(
        inspectFeatureCompletenessTool(root, {
          feature: 'resume plan',
          snapshot_id: before.snapshotId,
        })[0],
      ).toMatchObject({
        type: 'json',
        value: { sourceBinding: { status: 'stale' } },
      })
    })

    test('file contents cannot impersonate a second source record', () => {
      const root = fixture()
      fs.mkdirSync(path.join(root, 'release', 'tools'), { recursive: true })
      const first = 'release/tools/a.ts'
      const second = 'release/tools/b.ts'
      fs.writeFileSync(path.join(root, first), 'x')
      fs.writeFileSync(path.join(root, second), 'y')
      const mode = fs.statSync(path.join(root, second)).mode
      const before = inspectCodebaseStructure(root)
      inspectCodebaseStructureTool(root)
      fs.unlinkSync(path.join(root, second))
      fs.writeFileSync(path.join(root, first), `x\n${second}\0${mode}\0file\0y`)
      const after = inspectCodebaseStructure(root)
      expect(after.files).not.toContain(second)
      expect(after.snapshotId).not.toBe(before.snapshotId)
      expect(
        inspectFeatureCompletenessTool(root, {
          feature: 'resume plan',
          snapshot_id: before.snapshotId,
        })[0],
      ).toMatchObject({
        type: 'json',
        value: { sourceBinding: { status: 'stale' } },
      })
    })

    test('rejects a same-inode rewrite observed at the final metadata boundary', () => {
      const root = fixture()
      const file = path.join(root, 'sdk', 'src', 'resume-plan.ts')
      const original = fs.lstatSync.bind(fs)
      let calls = 0
      const stat = spyOn(fs, 'lstatSync').mockImplementation(((
        ...args: Parameters<typeof fs.lstatSync>
      ) => {
        if (fs.realpathSync(args[0]) === file && ++calls === 2)
          fs.writeFileSync(file, 'export const resumePlan = () => "wrong"')
        return original(...args)
      }) as typeof fs.lstatSync)
      try {
        expect(() => inspectCodebaseStructure(root)).toThrow(
          'Source changed during snapshot attestation',
        )
        expect(calls).toBe(2)
      } finally {
        stat.mockRestore()
      }
      expect(inspectCodebaseStructure(root).sourceBinding?.status).toBe(
        'complete',
      )
    })

    test('nested feature identity cannot borrow the enclosing snapshot', () => {
      const root = fixture()
      const inventory = inspectCodebaseStructure(root)
      inspectCodebaseStructureTool(root)
      const result = evaluateAuditCoverageTool(root, {
        snapshot_id: inventory.snapshotId,
        structural_receipts: inventory.subsystems.map((subsystem) => ({
          schema_version: 1,
          snapshot_id: inventory.snapshotId,
          shard_id: subsystem.id,
          subsystem_ids: [subsystem.id],
          files: inventory.files.filter(
            (file) =>
              (file.includes('/') ? file.split('/')[0] : '.') === subsystem.id,
          ),
          domains: [...auditDomains],
        })),
        features: [
          {
            schema_version: 1,
            snapshot_id: 'foreign-snapshot',
            feature: 'resume plan',
            evidence_kind: 'verified',
            evidence: {
              entrypoints: [],
              implementation: [],
              consumers: [],
              tests: [],
              docs: ['README.md'],
              failure_states: [],
            },
          },
        ],
      })
      const value = result[0]?.type === 'json' ? result[0].value : undefined
      expect(value).toMatchObject({
        inspectionComplete: false,
        readinessComplete: false,
      })
      expect(value).toMatchObject({
        incompleteFeatures: [
          { feature: 'resume plan', reason: 'snapshot_mismatch' },
        ],
      })
    })

    test('caller-declared maturity is not verified and actual inspection is not readiness', async () => {
      const root = fixture()
      const { inventory, readEvidence } = await capturedVerification(root)
      const structuralReceipts = inventory.subsystems.map((subsystem) => ({
        schemaVersion: 1 as const,
        snapshotId: inventory.snapshotId,
        shardId: subsystem.id,
        subsystemIds: [subsystem.id],
        files: inventory.files.filter(
          (file) =>
            (file.includes('/') ? file.split('/')[0] : '.') === subsystem.id,
        ),
        domains: [...auditDomains],
      }))
      for (const maturity of [
        'partial',
        'unwired',
        'absent',
        'unknown',
      ] as const) {
        const assessment = evaluateAuditCoverage({
          inventory,
          structuralReceipts,
          featureRecords: [
            {
              feature: 'resume plan',
              snapshotId: inventory.snapshotId,
              evidenceKind: 'verified',
              maturity,
              status: 'partial',
              missing: ['implementation', 'tests'],
              evidence: {
                entrypoints: [],
                implementation: [],
                consumers: [],
                tests: [],
                docs: ['README.md'],
                failureStates: [],
              },
            },
          ],
          readEvidence,
        })
        expect(assessment.inspectionComplete).toBe(false)
        expect(assessment.readinessComplete).toBe(false)
        expect(assessment.featureAssessments[0]).toMatchObject({
          assurance: 'heuristic',
          runtimeReadiness: 'not_assessed',
        })
      }
      const discovered = inspectFeatureCompleteness(
        root,
        'resume plan',
        inventory,
      )
      const promoted = promoteFeatureEvidence(
        discovered,
        inventory,
        readEvidence,
      )
      expect(promoted.verified).toBe(true)
      expect(promoted.record.status).not.toBe('complete')
      expect(promoted.record.maturity).toBe('unknown')
      expect(
        evaluateAuditCoverage({
          inventory,
          structuralReceipts,
          featureRecords: [promoted.record],
        }).readinessComplete,
      ).toBe(false)
    })

    test('a subsystem receipt cannot hide an omitted source file', async () => {
      const root = fixture()
      const { inventory, readEvidence } = await capturedVerification(root)
      const assessment = evaluateAuditCoverage({
        inventory,
        structuralReceipts: inventory.subsystems.map((subsystem) => ({
          schemaVersion: 1 as const,
          snapshotId: inventory.snapshotId,
          shardId: subsystem.id,
          subsystemIds: [subsystem.id],
          files: inventory.files
            .filter(
              (file) =>
                (file.includes('/') ? file.split('/')[0] : '.') ===
                subsystem.id,
            )
            .slice(0, 1),
          domains: [...auditDomains],
        })),
        featureRecords: [
          inspectFeatureCompleteness(root, 'resume plan', inventory),
        ],
        readEvidence,
      })
      expect(assessment.inspectionComplete).toBe(false)
      expect(assessment.incompleteFeatures).toEqual([])
      expect(assessment.uncoveredFiles.length).toBeGreaterThan(0)
    })
  },
)
