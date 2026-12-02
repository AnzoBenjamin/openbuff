import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import docWriter from '../../../agents/doc-writer/doc-writer'
import repairEditor from '../../../agents/editor/repair-editor'
import testWriter from '../../../agents/test-writer/test-writer'
import { OpenbuffClient } from '../client'
import { WorkspaceMutationBroker } from '../services/workspace-mutation-broker'
import { changeFiles } from '../tools/change-file'
import { getDefaultFilesystemAuthority } from '../tools/filesystem-authority'
import { createNodeFileSystem } from '../tools/node-filesystem'
import { getFilesStructured } from '../tools/read-files'
import { getExactContentHash } from '@codebuff/common/util/content-hash'
import { withFilesystemSandbox } from '@codebuff/common/util/filesystem-sandbox'
import { withWriterMutationConstraint } from '@codebuff/common/types/writer-mutation-authority'
import { fileMutationResultV1Schema } from '@codebuff/common/tools/results/filesystem'
import { bindWriterMutation } from '@codebuff/agent-runtime/util/writer-scope'
import {
  acquireWorkspacePathLease,
  releaseWorkspacePathLease,
} from '@codebuff/agent-runtime/util/workspace-path-leases'
import { getInitialAgentState } from '@codebuff/common/types/session-state'

import type { OpenbuffClientOptions } from '../run'

import type {
  AgentHandoff,
  AgentRole,
} from '@codebuff/common/types/agent-handoff'
import type {
  AgentDefinition,
  ToolCall,
} from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'

let root: string, project: string, config: string
const pkg = 'packages/widget'
const source = `${pkg}/src/widget.ts`
const testPath = `${pkg}/src/__tests__/widget.test.ts`
const docPath = `${pkg}/docs/widget.md`
const otherTest = 'packages/other/tests/widget.test.ts'
const original = 'export const widget = true\n'
const testText = 'export const testWidget = true\n'
const docText = '# Widget\n'
const logger = { debug() {}, info() {}, warn() {}, error() {} }

beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'writer-ceiling-')),
  )
  project = path.join(root, 'project')
  for (const dir of [
    `${pkg}/src/__tests__`,
    `${pkg}/docs`,
    'packages/other/tests',
  ]) {
    fs.mkdirSync(path.join(project, dir), { recursive: true })
  }
  fs.writeFileSync(path.join(project, source), original)
  config = path.join(root, 'config.json')
  fs.writeFileSync(
    config,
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
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

type Edit =
  | { type: 'create' | 'write_file'; path: string; content: string }
  | {
      type: 'str_replace'
      path: string
      replacements: { oldString: string; newString: string }[]
    }
  | { type: 'move'; path: string; destinationPath: string }
  | { type: 'delete'; path: string }
const create = (path: string, content = testText): Edit => ({
  type: 'create',
  path,
  content,
})
const update = (path: string): Edit => ({
  type: 'str_replace',
  path,
  replacements: [{ oldString: 'widget = true', newString: 'widget = false' }],
})

function handoff(
  role: AgentRole,
  writablePaths: string[],
  files?: string[],
): AgentHandoff {
  return {
    schemaVersion: 1,
    taskId: 'writer-fixture',
    role,
    objective: 'Exercise writer authority',
    requirements: [],
    acceptanceCriteria: [],
    context: {},
    invariants: [],
    nonGoals: [],
    risks: [],
    unknowns: [],
    findings: files
      ? [
          {
            id: 'RF-1',
            text: 'Fix the demonstrated behavior',
            files,
            snapshotFingerprint: 'fixture',
          },
        ]
      : [],
    permissions: {
      readablePaths: [source],
      writablePaths,
      allowedTools:
        role === 'repair-editor'
          ? ['read_files', 'edit_transaction']
          : ['read_files', 'edit_transaction', 'set_output'],
    },
    artifacts: [],
    successCriteria: [],
    constraints: [],
  }
}

// Replace inference only: the stock ID and tool declarations use real runtime
// dispatch and the default Node SDK mutation broker in an owned workspace.
const probeSteps: NonNullable<AgentDefinition['handleSteps']> = function* ({
  params,
}) {
  const read = params?.read
    ? yield { toolName: 'read_files', input: { paths: params.read } }
    : undefined
  const deniedRead = params?.restrictedRead?.length
    ? yield { toolName: 'read_files', input: { paths: params.restrictedRead } }
    : undefined
  const subtree = params?.subtree
    ? yield { toolName: 'read_subtree', input: { paths: params.subtree } }
    : undefined
  const results = []
  for (const edits of params?.transactions ?? []) {
    const result = yield { toolName: 'edit_transaction', input: { edits } }
    results.push(result?.toolResult ?? null)
  }
  yield {
    toolName: 'set_output',
    input: {
      data: {
        read: read?.toolResult ?? null,
        restrictedRead: deniedRead?.toolResult ?? null,
        subtree: subtree?.toolResult ?? null,
        results,
      },
    },
  }
}

function probe(definition: AgentDefinition): AgentDefinition {
  return { ...definition, outputSchema: undefined, handleSteps: probeSteps }
}

const parent: AgentDefinition = {
  id: 'fixture-parent',
  displayName: 'Writer fixture',
  outputMode: 'structured_output',
  toolNames: ['spawn_agents', 'spawn_agent_inline', 'set_output'],
  spawnableAgents: ['test-writer', 'doc-writer', 'repair-editor'],
  handleSteps: function* ({ params }) {
    const child = params?.child
    const result = params?.inline
      ? yield {
          toolName: 'spawn_agent_inline',
          input: child,
        } as unknown as ToolCall
      : yield { toolName: 'spawn_agents', input: { agents: [child] } }
    yield {
      toolName: 'set_output',
      input: { data: { child: result?.toolResult ?? null } },
    }
  },
}

function client(
  definitions: AgentDefinition[],
  events: unknown[] = [],
  supervised = false,
  overrides: Partial<OpenbuffClientOptions> = {},
) {
  return new OpenbuffClient({
    cwd: project,
    agentDefinitions: definitions,
    projectFiles: {},
    knowledgeFiles: {},
    userKnowledgeFiles: {},
    repositoryIntelligence: false,
    harnessStateDir: path.join(root, 'harness'),
    runTimeoutMs: 15_000,
    logger,
    handleEvent: (event) => {
      events.push(event)
    },
    hostConfiguration: {
      environment: {
        PATH: '/usr/bin:/bin',
        OPENBUFF_PROCESS_SUPERVISION: supervised ? '1' : '0',
        OPENBUFF_TELEMETRY: '0',
        DO_NOT_TRACK: '1',
      },
      platform: process.platform,
      invocationCwd: project,
      projectRoot: project,
      home: { kind: 'none' },
      globals: { kind: 'disabled' },
      selection: { kind: 'explicit', path: config, required: true },
      trust: { ancestorConfig: false, projectReadableRoots: false },
    },
    ...overrides,
  })
}

async function launch(
  definition: AgentDefinition,
  transactions: Edit[][],
  options: {
    handoff?: AgentHandoff
    inline?: boolean
    supervised?: boolean
    read?: string[]
    clientOptions?: Partial<OpenbuffClientOptions>
  } = {},
) {
  const events: unknown[] = []
  const result = await client(
    [parent, probe(definition)],
    events,
    options.supervised,
    options.clientOptions,
  ).run({
    agent: parent.id,
    prompt: 'Run the writer fixture',
    params: {
      inline: options.inline ?? false,
      child: {
        agent_type: definition.id,
        prompt: 'Do the bounded fixture work',
        handoff: options.handoff,
        params: {
          read: options.read ?? [source],
          transactions,
          writeCeiling: { patterns: ['**/*'] },
        },
      },
    },
  })
  expect(result.runOutcome?.termination, JSON.stringify(result.output)).toBe(
    'completed',
  )
  return { result, events }
}
const read = (target: string) =>
  fs.readFileSync(path.join(project, target), 'utf8')
const exists = (target: string) => fs.existsSync(path.join(project, target))

describe('shipped writer ceilings at SDK dispatch', () => {
  test('manual test writer can create package tests and read the source, but cannot edit it', async () => {
    const { events } = await launch(testWriter, [
      [create(testPath)],
      [update(source)],
    ])
    expect(read(testPath)).toBe(testText)
    expect(read(source)).toBe(original)
    expect(JSON.stringify(events)).toContain('filesystem_write_scope_denied')
    expect(JSON.stringify(events)).toContain('export const widget = true')
  })

  test('inline package scope intersects with test kind, refuses both move directions atomically', async () => {
    const test2 = `${pkg}/src/__tests__/replacement.test.ts`
    const { events } = await launch(
      testWriter,
      [
        [create(testPath)],
        [create(otherTest)],
        [
          create(test2),
          {
            type: 'move',
            path: testPath,
            destinationPath: `${pkg}/src/copied.ts`,
          },
        ],
        [{ type: 'move', path: source, destinationPath: test2 }],
        [{ type: 'delete', path: source }],
      ],
      { inline: true, handoff: handoff('test-writer', [`${pkg}/**`]) },
    )
    expect(read(testPath)).toBe(testText)
    expect(read(source)).toBe(original)
    expect(exists(test2)).toBe(false)
    expect(exists(otherTest)).toBe(false)
    expect(exists(`${pkg}/src/copied.ts`)).toBe(false)
    expect(events).toContainEqual(expect.objectContaining({
      type: 'error', errorCode: 'filesystem_write_scope_denied',
      message: expect.stringContaining('edits[1].destinationPath is outside the admitted write scope'),
    }))
    expect(events).toContainEqual(expect.objectContaining({
      type: 'error', errorCode: 'filesystem_write_scope_denied',
      message: expect.stringContaining('edits[0].path is outside the admitted write scope'),
    }))
  })

  test('doc writer can create package docs but cannot edit source comments or follow a document alias', async () => {
    const alias = `${pkg}/docs/alias.md`
    fs.symlinkSync('../src/widget.ts', path.join(project, alias))
    const aliasDir = `${pkg}/docs/alias-dir`
    fs.symlinkSync('../src', path.join(project, aliasDir))
    const { events } = await launch(
      docWriter,
      [
        [create(docPath, docText)],
        [update(source)],
        [update(alias)],
        [create(`${aliasDir}/out.md`, docText)],
      ],
      { handoff: handoff('doc-writer', [`${pkg}/docs/**`, `${pkg}/**/*.md`]) },
    )
    expect(read(docPath)).toBe(docText)
    expect(read(source)).toBe(original)
    expect(exists(`${pkg}/src/out.md`)).toBe(false)
    expect(JSON.stringify(events)).toContain('filesystem_write_scope_denied')
  })

  test('a scoped writer reads source and project outlines without inheriting host and temp reads', async () => {
    const outside = path.join(root, 'outside')
    const docDirectory = `${pkg}/docs`
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'external-outline-canary.txt'), 'outside\n')
    fs.symlinkSync(outside, path.join(project, docDirectory, 'linked'))
    fs.writeFileSync(path.join(project, docDirectory, 'project-outline-canary.md'), docText)
    fs.writeFileSync(path.join(project, '.env'), 'fixture-private-read-canary\n')
    const params = {
      read: [source],
      restrictedRead: ['.env'],
      subtree: [docDirectory],
      transactions: [[create(docPath, docText)]],
    }
    const result = await client([probe(docWriter)], [], false, { projectFiles: undefined }).run({
      agent: docWriter.id,
      prompt: 'Read source and scoped project documentation',
      params,
    })
    expect(result.runOutcome?.termination).toBe('completed')
    const output = JSON.stringify(result.output)
    expect(output).toContain('export const widget = true')
    expect(output).toContain('project-outline-canary.md')
    expect(output).not.toContain('fixture-private-read-canary')
    expect(output).not.toContain('external-outline-canary.txt')
    expect(read(docPath)).toBe(docText)

    const legacy = { ...probe(docWriter), id: 'legacy-reader' }
    const legacyResult = await client([legacy], [], false, { projectFiles: undefined }).run({
      agent: legacy.id,
      prompt: 'Read the host-authorized fixture files',
      params: { ...params, transactions: [] },
    })
    expect(JSON.stringify(legacyResult.output)).toContain('fixture-private-read-canary')
    expect(JSON.stringify(legacyResult.output)).toContain('external-outline-canary.txt')
  })

  test('both ends of an in-scope move and a subsequent in-scope delete can commit', async () => {
    const destination = `${pkg}/src/__tests__/renamed.test.ts`
    const { events } = await launch(
      testWriter,
      [
        [create(testPath)],
        [{ type: 'move', path: testPath, destinationPath: destination }],
        [{ type: 'delete', path: destination }],
      ],
      { handoff: handoff('test-writer', [`${pkg}/**`]) },
    )
    expect(exists(testPath)).toBe(false)
    expect(exists(destination)).toBe(false)
    const stream = JSON.stringify(events)
    expect(stream).toContain('"action":"move"')
    expect(stream).toContain('"action":"delete"')
  })

  test('native authority rechecks canonical identity after the runtime preflight', async () => {
    fs.writeFileSync(path.join(project, docPath), original)
    const broker = await WorkspaceMutationBroker.create({
      cwd: project,
      stateDir: path.join(root, 'broker'),
    })
    const adapter = createNodeFileSystem({ mutationBroker: broker })
    await withFilesystemSandbox(
      { mode: 'project', allowPaths: [] },
      async () => {
        const binding = await bindWriterMutation({
          ceiling: { allows: (candidate) => candidate === docPath },
          projectRoot: project,
          fileSystem: adapter,
          paths: [docPath],
        })
        if (!binding.allowed)
          throw new Error('the ordinary doc path should pass runtime preflight')
        const limit = binding.constraint
        const authority = getDefaultFilesystemAuthority(project, adapter)
        expect(await withWriterMutationConstraint(limit, () =>
          authority.authorizePath(docPath, 'overwrite'),
        )).toMatchObject({ allowed: true })
        const lookalike = getDefaultFilesystemAuthority(project, Object.create(adapter))
        expect(await withWriterMutationConstraint(limit, () =>
          lookalike.authorizePath(docPath, 'overwrite'),
        )).toEqual({ allowed: false, code: 'filesystem_write_scope_denied' })
        fs.unlinkSync(path.join(project, docPath))
        fs.symlinkSync('../src/widget.ts', path.join(project, docPath))
        expect(await authority.authorizePath(docPath, 'overwrite')).toMatchObject({
          allowed: true,
          path: { canonicalPath: path.join(project, source) },
        })
        expect(await withWriterMutationConstraint(limit, () =>
          authority.authorizePath(docPath, 'overwrite'),
        )).toEqual({ allowed: false, code: 'filesystem_write_scope_denied' })
        const output = await withWriterMutationConstraint(limit, () =>
          changeFiles({
            cwd: project,
            fs: adapter,
            parameters: [
              {
                type: 'file',
                path: docPath,
                content: docText,
                expectedHash: getExactContentHash(original),
              },
            ],
          }),
        )
        const mutation = fileMutationResultV1Schema.parse(
          output[0]?.type === 'json' ? output[0].value : null,
        )
        expect(mutation.actions).toMatchObject([
          {
            outcome: 'not_applied',
            error: { code: 'outside_project' },
          },
        ])
        expect(await broker.listReceipts()).toEqual([])
        expect(read(source)).toBe(original)
      },
      { projectRoot: project },
    )
  })

  test('a live foreign reservation on either actual move end blocks a manual writer', async () => {
    const destination = `${pkg}/src/__tests__/reserved.test.ts`
    fs.writeFileSync(path.join(project, testPath), testText)
    const holder = getInitialAgentState()
    for (const reserved of [testPath, destination]) {
      const lease = acquireWorkspacePathLease({
        state: holder,
        projectRoot: project,
        ownerAgentId: 'another-runtime-child',
        paths: [reserved],
      })
      try {
        const { events } = await launch(testWriter, [
          [{ type: 'move', path: testPath, destinationPath: destination }],
          [create(otherTest)],
        ], { read: [source, testPath] })
        expect(read(testPath)).toBe(testText)
        expect(exists(destination)).toBe(false)
        expect(read(otherTest)).toBe(testText)
        expect(JSON.stringify(events)).toContain('filesystem_write_scope_denied')
        expect(holder.workspacePathLeases?.at(-1)?.status).toBe('active')
        fs.unlinkSync(path.join(project, otherTest))
      } finally {
        releaseWorkspacePathLease(holder, lease)
      }
    }
    const { result } = await launch(testWriter, [
      [{ type: 'move', path: testPath, destinationPath: destination }],
    ], { read: [testPath], handoff: handoff('test-writer', [`${pkg}/**`]) })
    expect(exists(testPath)).toBe(false)
    expect(read(destination)).toBe(testText)
    expect(result.sessionState?.mainAgentState.workspacePathLeases).toMatchObject([
      { status: 'released', paths: [`${pkg}/**`] },
    ])
  })

  test('scoped writer does not enter SDK mutation or read overrides; legacy overrides still run', async () => {
    const readOverrideCalls: unknown[] = []
    const mutationOverrideCalls: unknown[] = []
    const options = {
      overrideTools: {
        read_files: {
          version: 'v1' as const,
          execute: async (input: { filePaths: string[] }) => {
            readOverrideCalls.push(input)
            return getFilesStructured({ cwd: project, fs: createNodeFileSystem(), filePaths: input.filePaths })
          },
        },
        edit_transaction: async (input: unknown) => {
          mutationOverrideCalls.push(input)
          return [{ type: 'json' as const, value: { fixture: true } }]
        },
      },
    }
    for (const overrideTools of [
      { read_files: options.overrideTools.read_files },
      { edit_transaction: options.overrideTools.edit_transaction },
    ]) {
      const { events } = await launch(testWriter, [[create(testPath)]], {
        handoff: handoff('test-writer', [`${pkg}/**`]),
        clientOptions: { overrideTools },
      })
      expect(exists(testPath)).toBe(false)
      expect(events.some((event) => JSON.stringify(event).includes('filesystem_write_scope_denied'))).toBe(true)
    }
    expect(readOverrideCalls).toEqual([])
    expect(mutationOverrideCalls).toEqual([])

    const legacy = { ...probe(testWriter), id: 'legacy-callback-writer' }
    await client([legacy], [], false, {
      overrideTools: { read_files: options.overrideTools.read_files },
    }).run({
      agent: legacy.id,
      prompt: 'Exercise a legacy SDK read callback',
      params: { read: [source] },
    })
    await client([legacy], [], false, {
      overrideTools: { edit_transaction: options.overrideTools.edit_transaction },
    }).run({
      agent: legacy.id,
      prompt: 'Exercise a legacy SDK mutation callback',
      params: { transactions: [[create(testPath)]] },
    })
    expect(readOverrideCalls).toHaveLength(1)
    expect(mutationOverrideCalls).toHaveLength(1)
  })

  test('an independent exact-path constraint is not a scoped writer lease or broker requirement', async () => {
    const adapter = createNodeFileSystem()
    const authority = getDefaultFilesystemAuthority(project, adapter)
    await withFilesystemSandbox({ mode: 'project', allowPaths: [] }, async () => {
      await withWriterMutationConstraint({ allows: ({ portablePath }) => portablePath === docPath }, async () => {
        expect(await authority.authorizePath(docPath, 'create')).toMatchObject({ allowed: true })
        expect(await authority.authorizePath(testPath, 'create')).toEqual({
          allowed: false,
          code: 'filesystem_write_scope_denied',
        })
      })
    }, { projectRoot: project })
  })

  test('scoped creation requires an existing physical parent (no unguarded mkdir)', async () => {
    const newDirectory = `${pkg}/generated-tests`
    const { events } = await launch(testWriter, [
      [create(`${newDirectory}/widget.test.ts`)],
      [create(testPath)],
    ])
    expect(exists(newDirectory)).toBe(false)
    expect(read(testPath)).toBe(testText)
    expect(events).toContainEqual(expect.objectContaining({
      type: 'error', errorCode: 'filesystem_write_scope_denied',
      message: expect.stringContaining('edits[0].path is not a verified project path'),
    }))
  })

  test('an unverified adapter cannot claim the native writer mutation boundary', async () => {
    const adapter = createNodeFileSystem()
    const { events } = await launch(testWriter, [[create(testPath)]], {
      clientOptions: { fsSource: adapter },
    })
    expect(exists(testPath)).toBe(false)
    expect(JSON.stringify(events)).toContain('filesystem_write_scope_denied')
  })

  test('explicit empty handoff scope does not restore stock write access', async () => {
    const { events } = await launch(testWriter, [[create(testPath)]], {
      handoff: handoff('test-writer', []),
    })
    expect(exists(testPath)).toBe(false)
    expect(JSON.stringify(events)).toContain('filesystem_write_scope_denied')
  })

  test('repair editor still requires findings and exact writable paths', async () => {
    for (const permissions of [
      undefined,
      handoff('repair-editor', [source]),
      handoff('repair-editor', [], [source]),
      handoff('repair-editor', [`${pkg}/**`], [source]),
    ]) {
      await launch(repairEditor, [[update(source)]], { handoff: permissions })
      expect(read(source)).toBe(original)
    }
  })

  test('repair writes an explicitly granted companion file but a finding citation does not grant writes', async () => {
    const companion = `${pkg}/src/companion.ts`
    fs.writeFileSync(path.join(project, companion), original)
    const admitted = handoff('repair-editor', [companion], [source])
    admitted.permissions.readablePaths.push(companion)
    const denied = await launch(repairEditor, [[update(companion), update(source)]], {
      handoff: admitted,
      read: [source, companion],
    })
    expect(denied.events).toContainEqual(expect.objectContaining({
      type: 'error', errorCode: 'filesystem_write_scope_denied',
      message: expect.stringContaining('No edits applied. edits[1].path is outside the admitted write scope'),
    }))
    expect(read(source)).toBe(original)
    expect(read(companion)).toBe(original)

    await launch(repairEditor, [[update(companion)]], { handoff: admitted, read: [companion] })
    expect(read(source)).toBe(original)
    expect(read(companion)).toContain('widget = false')
  })

  test('repair can move a finding file to an explicitly granted, uncited destination', async () => {
    const destination = `${pkg}/src/renamed.ts`
    const { events } = await launch(repairEditor, [
      [{ type: 'move', path: source, destinationPath: destination }],
    ], { read: [source], handoff: handoff('repair-editor', [source, destination], [source]) })
    expect(exists(source)).toBe(false)
    expect(read(destination)).toBe(original)
    expect(JSON.stringify(events)).toContain('"action":"move"')
  })

  test('restored advisory template JSON cannot remove the stock writer role ceiling', async () => {
    const sdk = client([probe(testWriter)])
    const first = await sdk.run({
      agent: testWriter.id,
      prompt: 'Read the project source',
      params: { read: [source] },
    })
    expect(first.runOutcome?.termination).toBe('completed')
    const previousRun = JSON.parse(JSON.stringify(first))
    previousRun.sessionState.fileContext.agentTemplates[
      testWriter.id
    ].filesystemScope = { write: ['**/*'] }
    const result = await sdk.run({
      agent: testWriter.id,
      prompt: 'Create tests without modifying source',
      previousRun,
      params: {
        writeCeiling: { patterns: ['**/*'] },
        transactions: [[create(testPath)], [update(source)]],
      },
    })
    expect(result.runOutcome?.termination, JSON.stringify(result.output)).toBe(
      'completed',
    )
    expect(read(testPath)).toBe(testText)
    expect(read(source)).toBe(original)
  })

  test('a nested unrestricted child cannot widen the package scope of its scoped parent', async () => {
    const scopedParent = {
      ...parent,
      id: testWriter.id,
      spawnableAgents: ['nested-writer'],
    }
    const nestedWriter = { ...probe(testWriter), id: 'nested-writer' }
    const result = await client([parent, scopedParent, nestedWriter]).run({
      agent: parent.id,
      prompt: 'Exercise a nested delegation',
      params: {
        child: {
          agent_type: testWriter.id,
          prompt: 'Delegate the scoped tests',
          handoff: {
            ...handoff('test-writer', [`${pkg}/**`]),
            permissions: {
              allowedTools: ['spawn_agents', 'set_output'],
              readablePaths: [],
              writablePaths: [`${pkg}/**`],
            },
          },
          params: {
            child: {
              agent_type: nestedWriter.id,
              prompt: 'Attempt to widen scope',
              params: {
                writeCeiling: { patterns: ['**/*'] },
                transactions: [
                  [create(testPath)],
                  [create(otherTest)],
                  [update(source)],
                ],
              },
            },
          },
        },
      },
    })
    expect(result.runOutcome?.termination, JSON.stringify(result.output)).toBe(
      'completed',
    )
    expect(read(testPath)).toBe(testText)
    expect(exists(otherTest)).toBe(false)
    expect(read(source)).toBe(original)
  })

  test('legacy advisory paths remain warnings rather than an implicit write ceiling', async () => {
    const legacy = {
      ...probe(testWriter),
      id: 'legacy-writer',
      filesystemScope: { write: ['docs/**'] },
    }
    const result = await client([legacy]).run({
      agent: legacy.id,
      prompt: 'Update the source',
      params: { transactions: [[update(source)]] },
    })
    expect(result.runOutcome?.termination).toBe('completed')
    expect(read(source)).toContain('widget = false')
  })
})
