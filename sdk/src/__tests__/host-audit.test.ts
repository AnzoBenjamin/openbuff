import { describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { auditCoverageDomains } from '@codebuff/common/tools/params/tool/audit-intelligence'
import { getExactContentHash } from '@codebuff/common/util/content-hash'

import synthesizer from '../../../agents/synthesizer/synthesizer'
import { runHostAudit, type HostAuditOptions } from '../services/host-audit'
import { WorkspaceMutationBroker } from '../services/workspace-mutation-broker'
import { createNodeFileSystem } from '../tools/node-filesystem'
import { writeAuditFindings } from '../tools/write-audit-findings'

const draft = '# Audit report\n\nSource inspection only; release readiness was not assessed.'
const source = 'export function exportFeature() { return 1 }\n'
const sessions = '.agents/sessions'
const handleSteps = synthesizer.handleSteps!

async function fixture(run: (args: HostAuditOptions) => Promise<void>) {
  const temp = await mkdtemp(path.join(tmpdir(), 'openbuff-host-audit-'))
  const cwd = path.join(temp, 'repo')
  try {
    await mkdir(path.join(cwd, sessions), { recursive: true })
    for (const dir of ['agents', 'cli', 'sdk']) {
      await mkdir(path.join(cwd, dir))
      await writeFile(path.join(cwd, dir, 'export.ts'), source)
    }
    const broker = await WorkspaceMutationBroker.create({ cwd, stateDir: path.join(temp, 'host') })
    await run({
      cwd,
      fs: createNodeFileSystem({ mutationBroker: broker }),
      lane: 'durable',
      features: ['export'],
      async auditShard({ subsystemId, files, domains }) {
        expect(files).toEqual([{ path: `${subsystemId}/export.ts`, content: source }])
        expect(domains).toEqual([...auditCoverageDomains])
        return checked(files[0]!.path)
      },
      handleSteps,
      async draft({ evidence }) {
        expect(evidence).toContain('No issues found across all 8 declared domains')
        expect(evidence).not.toContain('openbuff-audit-findings-v1')
        return draft
      },
    })
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

function checked(file: string) {
  return {
    findings: [],
    noIssuesFound: true,
    coverage: { files: [file], domains: [...auditCoverageDomains] },
  }
}

async function reportPaths(cwd: string) {
  const slugs = await readdir(path.join(cwd, sessions))
  const files = await Promise.all(
    slugs.map(async (slug) =>
      (await readdir(path.join(cwd, sessions, slug))).map((file) => `${sessions}/${slug}/${file}`),
    ),
  )
  return files.flat().filter((file) => file.endsWith('/AUDIT-REPORT.md'))
}

const shouldNotRun = () => {
  throw new Error('No auditor or renderer should be called in the no-write lane')
}

describe.skipIf(process.platform !== 'linux')('SDK host-owned audit synthesis', () => {
  test('joins exact host-assigned shards, reattests coverage and returns the native exclusive report receipt', async () => {
    await fixture(async (options) => {
      const result = await runHostAudit(options)
      expect(result).toMatchObject({
        status: 'written',
        lane: 'durable',
        inspectionComplete: true,
        readinessComplete: false,
        reportReceipt: { contentHash: getExactContentHash(`${draft}\n`) },
      })
      if (result.status !== 'written') throw new Error(result.reason)
      const session = `${sessions}/${result.reportReceipt.sessionSlug}`
      expect(result.reportPath).toBe(`${session}/AUDIT-REPORT.md`)
      expect(await reportPaths(options.cwd)).toEqual([result.reportPath])
      expect(await readFile(path.join(options.cwd, result.reportPath), 'utf8')).toBe(`${draft}\n`)
      expect((await readdir(path.join(options.cwd, session, 'findings'))).sort()).toEqual([
        'shard-1.md',
        'shard-2.md',
        'shard-3.md',
      ])
      expect((await readdir(path.join(options.cwd, session))).sort()).toEqual([
        'AUDIT-REPORT.md',
        'findings',
      ])
      expect(await readFile(path.join(options.cwd, 'sdk/export.ts'), 'utf8')).toBe(source)
    })
  })

  test.each(['plan', 'read-only', 'unwritable'] as const)(
    '%s stays inline, even when durable callbacks and replay-shaped fields are provided',
    async (lane) => {
      await fixture(async (options) => {
        const input = {
          ...options,
          lane,
          auditShard: shouldNotRun,
          draft: shouldNotRun,
          params: { lane: 'durable' },
          previousRun: { status: 'written' },
        }
        expect(await runHostAudit(input)).toMatchObject({
          status: 'inline',
          lane,
          inspectionComplete: false,
        })
        expect(await readdir(path.join(options.cwd, sessions))).toEqual([])
      })
    },
  )

  test('unregistered adapter or aliased scratch never enters the durable lane', async () => {
    await fixture(async (options) => {
      const { cwd } = options
      const guarded = { ...options, auditShard: shouldNotRun, draft: shouldNotRun }
      const injected = { ...options.fs }
      expect(await runHostAudit({ ...guarded, fs: injected })).toMatchObject({
        status: 'inline',
        lane: 'unwritable',
      })
      const scratch = path.join(cwd, sessions)
      if (process.geteuid?.() !== 0) {
        await chmod(scratch, 0o500)
        try {
          expect(await runHostAudit(guarded)).toMatchObject({
            status: 'inline',
            lane: 'unwritable',
          })
          expect(await readdir(scratch)).toEqual([])
        } finally {
          await chmod(scratch, 0o700)
        }
      }
      const alias = path.join(cwd, 'alias')
      await mkdir(alias)
      await rm(path.join(cwd, sessions), { recursive: true })
      await symlink(alias, path.join(cwd, sessions), 'dir')
      expect(await runHostAudit(guarded)).toMatchObject({ status: 'inline', lane: 'unwritable' })
      expect(await readdir(alias)).toEqual([])
    })
  })

  test.each(['partial', 'borrowed', 'prose'] as const)(
    '%s output cannot mint shard custody',
    async (fault) => {
      await fixture(async (options) => {
        const { cwd } = options
        const planted = await writeAuditFindings({
          cwd,
          fs: options.fs,
          parameters: {
            ...checked('sdk/export.ts'),
            sessionSlug: 'borrowed',
            shardId: 'shard-1',
            snapshotId: 'earlier-run',
            coverage: {
              ...checked('sdk/export.ts').coverage,
              subsystemIds: ['sdk'],
              featureIds: [],
            },
          },
        })
        expect(planted.output[0]!.value).toHaveProperty('structuralReceipt')
        const result = await runHostAudit({
          ...options,
          auditShard: async ({ files, subsystemId }) => {
            if (subsystemId !== 'sdk') return checked(files[0]!.path)
            if (fault === 'borrowed')
              return { ...checked(files[0]!.path), ...planted.output[0]!.value }
            if (fault === 'prose') return 'Checked all files; my report is written.'
            return {
              ...checked(files[0]!.path),
              coverage: { files: ['cli/export.ts'], domains: ['correctness'] },
            }
          },
          draft: shouldNotRun,
        })
        expect(result).toMatchObject({ status: 'inline', reason: 'unverified-shard' })
        expect(await readdir(path.join(cwd, sessions))).toEqual(['borrowed'])
        expect(await reportPaths(cwd)).toEqual([])
      })
    },
  )

  test('heuristic feature coverage does not bind the synthesizer', async () => {
    await fixture(async (options) => {
      expect(
        await runHostAudit({ ...options, features: ['idonotexist'], draft: shouldNotRun }),
      ).toMatchObject({ status: 'inline', reason: 'coverage-incomplete' })
      expect(await reportPaths(options.cwd)).toEqual([])
    })
  })

  test.each(['source', 'artifact', 'collision'] as const)(
    'refuses to claim a report after %s changes during drafting',
    async (fault) => {
      await fixture(async (options) => {
        const { cwd } = options
        const result = await runHostAudit({
          ...options,
          async draft() {
            const [slug] = await readdir(path.join(cwd, sessions))
            if (!slug) throw new Error('fixture did not reach the owned draft')
            const base = path.join(cwd, sessions, slug)
            if (fault === 'source')
              await writeFile(path.join(cwd, 'sdk/export.ts'), source.replace('1', '2'))
            else if (fault === 'artifact') await rm(path.join(base, 'findings/shard-2.md'))
            else await writeFile(path.join(base, 'AUDIT-REPORT.md'), 'operator-owned\n')
            return draft
          },
        })
        expect(result.status).toBe('inline')
        expect(result).not.toHaveProperty('reportPath')
        if (fault === 'collision') {
          const [existing] = await reportPaths(cwd)
          expect(await readFile(path.join(cwd, existing!), 'utf8')).toBe('operator-owned\n')
        } else {
          expect(await reportPaths(cwd)).toEqual([])
        }
      })
    },
  )

  test('a real create cannot validate a borrowed mutation receipt ID', async () => {
    await fixture(async (options) => {
      const prior = await runHostAudit(options)
      if (prior.status !== 'written') throw new Error(prior.reason)
      const result = await runHostAudit({
        ...options,
        handleSteps: function* (context): ReturnType<typeof handleSteps> {
          const shipped = handleSteps(context)
          let step = shipped.next()
          while (!step.done) {
            const call = step.value
            if (typeof call === 'object' && 'toolName' in call && call.toolName === 'set_output') {
              const receipt = call.input.reportReceipt as Record<string, unknown>
              yield {
                ...call,
                input: {
                  ...call.input,
                  reportReceipt: {
                    ...receipt,
                    mutationReceiptId: prior.reportReceipt.mutationReceiptId,
                  },
                },
              }
              return
            }
            step = shipped.next(yield call)
          }
        },
      })
      expect(result).toMatchObject({ status: 'inline', reason: 'synthesis-unconfirmed' })
      expect(result).not.toHaveProperty('reportPath')
      expect(await reportPaths(options.cwd)).toHaveLength(2) // Both native creates; only one was claimed.
    })
  })

  test.each([
    'foreign-read',
    'foreign-create',
    'different-draft',
    'shell',
    'forged-success',
  ] as const)('blocks %s at the scoped synthesis dispatch', async (fault) => {
    await fixture(async (options) => {
      const result = await runHostAudit({
        ...options,
        handleSteps: function* (context): ReturnType<typeof handleSteps> {
          const shipped = handleSteps(context)
          if (fault === 'foreign-read') {
            yield { toolName: 'read_files', input: { paths: ['sdk/export.ts'] } }
          } else if (fault === 'shell') {
            yield { toolName: 'run_terminal_command', input: { command: 'do-not-execute' } }
          } else if (fault === 'forged-success') {
            yield {
              toolName: 'set_output',
              input: {
                status: 'written',
                reportPath: 'replayed',
                reportReceipt: { mutationReceiptId: 'borrowed' },
              },
            }
          } else {
            let step = shipped.next()
            while (!step.done) {
              if (
                typeof step.value === 'object' &&
                'toolName' in step.value &&
                step.value.toolName === 'edit_transaction'
              ) {
                const grant = context.config?.auditSynthesis as { reportPath: string }
                yield {
                  toolName: 'edit_transaction',
                  input: {
                    edits: [
                      {
                        type: 'create',
                        path: fault === 'foreign-create' ? 'sdk/foreign.md' : grant.reportPath,
                        content: 'Not the approved draft.',
                      },
                    ],
                  },
                }
                break
              }
              step = shipped.next(yield step.value)
            }
          }
        },
      })
      expect(result.status).toBe('inline')
      expect(result).not.toHaveProperty('reportPath')
      expect(await reportPaths(options.cwd)).toEqual([])
      expect(await readdir(path.join(options.cwd, 'sdk'))).toEqual(['export.ts'])
    })
  })
})
