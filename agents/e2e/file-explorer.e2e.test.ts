import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'

import { OpenbuffClient } from '../../sdk/src/client'
import { createSdkCallbackFixture } from '../../sdk/src/__tests__/sdk-callback-fixture'
import { createNodeFileSystem } from '../../sdk/src/tools/node-filesystem'
import fileLister from '../file-explorer/file-lister'
import filePicker from '../file-explorer/file-picker'
import generalAgent from '../general-agent/general-agent'

import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'

let fixture: ReturnType<typeof createSdkCallbackFixture>
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>
beforeEach(() => {
  fixture = createSdkCallbackFixture('file-explorer')
  const forbid = () => {
    throw new Error('Discovery fixture forbids provider/network requests')
  }
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(async () => forbid(), { preconnect: forbid }),
  )
})
afterEach(() => {
  const fetchCalls = fetchSpy.mock.calls.length
  fetchSpy.mockRestore()
  fixture.close()
  expect(fetchCalls).toBe(0)
})

function writePaths(paths: string[]) {
  for (const path of paths) {
    const target = fixture.file(path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, 'fixture content\n')
  }
}

function client(
  lister = fileLister,
  fileFilter?: (path: string) => { status: 'blocked' | 'allow' },
) {
  return new OpenbuffClient({
    ...fixture.options,
    fileFilter,
    projectFiles: undefined,
    repositoryIntelligence: false,
    fsSource: createNodeFileSystem(),
    agentDefinitions: [filePicker, lister].map((def) => ({
      ...def,
      model: 'offline-fixture',
    })) as AgentDefinition[],
  })
}

const paths = [
  'packages/backend/files/example.ts',
  'packages/backend/bin/Dockerfile',
  'packages/backend/assets/  contrôle avec espaces  ',
  'packages/backend/assets/notes 2026',
  'packages/peer/files/second.ts',
  'files/example.ts',
]

test('real joined picker preserves canonical paths in two nested scopes without a host index', async () => {
  writePaths([
    ...paths,
    'packages/backend-extra/escape.ts',
    'packages/other/not-requested.ts',
  ])
  const config = fixture.file('no-index.json')
  writeFileSync(config, JSON.stringify({
    defaultModel: 'fixture/offline-fixture',
    indexing: { enabled: false },
    providers: { fixture: { type: 'openai-compatible', baseURL: 'http://127.0.0.1:1/v1', models: ['offline-fixture'] } },
  }))
  const result = await new OpenbuffClient({
    ...fixture.options,
    projectFiles: undefined,
    repositoryIntelligence: false,
    fsSource: createNodeFileSystem(),
    agentDefinitions: [filePicker, fileLister].map((def) => ({ ...def, model: 'offline-fixture' })) as AgentDefinition[],
    hostConfiguration: { ...fixture.options.hostConfiguration!, selection: { kind: 'explicit', path: config, required: true } },
  }).run({
    agent: 'file-picker',
    prompt: 'Find repository files',
    params: { directories: ['packages/backend', 'packages/peer', 'files'] },
  })
  expect(result.output).toMatchObject({
    type: 'structuredOutput',
    value: {
      files: expect.arrayContaining(
        paths.map((path) => expect.objectContaining({ path, basis: 'live' })),
      ),
      retrieval: {
        version: 1,
        pathBasis: 'project-relative',
        status: 'complete',
        candidateCount: paths.length,
        child: {
          status: 'completed',
          outcome: 'ok',
          receiptId: expect.any(String),
        },
        // The captured configuration explicitly disables indexing; the live
        // fallback still proves complete coverage of the requested scopes.
        observations: expect.arrayContaining([
          { source: 'index', status: 'unavailable' },
          { source: 'live', status: 'complete', scope: 'packages/backend' },
        ]),
      },
    },
  })
})

test('local fallback stays completed when the picker itself is joined', async () => {
  writePaths(['files/Makefile'])
  const root: AgentDefinition = {
    id: 'discovery-fixture-root',
    displayName: 'Discovery fixture',
    model: 'offline-fixture',
    toolNames: ['spawn_agents', 'set_output'],
    spawnableAgents: ['file-picker'],
    outputMode: 'structured_output',
    handleSteps: function* () {
      const { toolResult } = yield {
        toolName: 'spawn_agents',
        input: {
          agents: [
            {
              agent_type: 'file-picker',
              prompt: 'Find files',
              params: { directories: ['files'] },
            },
          ],
        },
      }
      yield { toolName: 'set_output', input: { joined: toolResult ?? [] } }
    },
  }
  const result = await client().run({ agent: root, prompt: 'Join the picker' })
  expect(result.output).toMatchObject({
    type: 'structuredOutput',
    value: {
      joined: [
        {
          type: 'json',
          value: [
            {
              agentReceipt: { status: 'completed', outcome: 'ok' },
              value: {
                type: 'structuredOutput',
                value: {
                  files: [{ path: 'files/Makefile', basis: 'live' }],
                  retrieval: {
                    status: 'complete',
                    child: { status: 'completed' },
                  },
                },
              },
            },
          ],
        },
      ],
    },
  })
})

test('real empty and capped local inventories are distinguishable', async () => {
  mkdirSync(fixture.file('scope/empty'), { recursive: true })
  writePaths(Array.from({ length: 12 }, (_, i) => `scope/full/path-${i}`))
  const sdk = client()
  const empty = await sdk.run({
    agent: 'file-picker',
    prompt: 'Find files',
    params: { directories: ['scope/empty'] },
  })
  expect(empty.output).toMatchObject({
    type: 'structuredOutput',
    value: { files: [], retrieval: { status: 'empty', candidateCount: 0 } },
  })
  const capped = await sdk.run({
    agent: 'file-picker',
    prompt: 'Find files',
    params: { directories: ['scope/full'] },
  })
  expect(capped.output).toMatchObject({
    type: 'structuredOutput',
    value: {
      retrieval: { status: 'partial', candidateCount: 12, omittedCount: 4 },
    },
  })
  if (capped.output.type !== 'structuredOutput')
    throw new Error('Missing cap output')
  expect((capped.output.value as { files: unknown[] }).files).toHaveLength(8)
})

test('real failed child is not an empty or successful picker result', async () => {
  const crashedLister = {
    ...fileLister,
    handleSteps: function* () {
      throw new Error('Intentional discovery fixture crash')
    },
  }
  const result = await client(crashedLister).run({
    agent: 'file-picker',
    prompt: 'Find files',
  })
  expect(result.output).toMatchObject({
    type: 'structuredOutput',
    value: {
      files: [],
      retrieval: { status: 'failed', child: { status: 'failed' } },
    },
  })
})

test('real general-agent bootstrap dispatch sees exact file contents and reports inventory-only and refused paths', async () => {
  writePaths([
    '.gitignore',
    'bin/run',
    'service.v2/module.ts',
    'explicit.dir/file.ts',
    '.env',
  ])
  writeFileSync(fixture.file('.gitignore'), 'build/\n')
  writeFileSync(fixture.file('bin/run'), '#!/bin/sh\nexit 0\n')
  // Drive the shipped, serialized bootstrap through the real SDK. Replace
  // only model inference (and its unrelated pruner) with a scripted answer.
  const handleSteps = new Function(`return function* (args) {
    const steps = (${generalAgent.handleSteps!.toString()})(args)
    let next = steps.next()
    while (!next.done) {
      const action = next.value
      if (action === 'STEP') {
        next = steps.next({ stepsComplete: true, agentState: { output: { summary: 'Offline fixture answer' } } })
      } else if (action?.toolName === 'spawn_agent_inline') {
        next = steps.next({ toolResult: [] })
      } else {
        const feedback = yield action
        if (action?.toolName === 'read_files') {
          const rows = feedback.toolResult?.find(part => part.type === 'json')?.value?.results ?? []
          for (const [path, content] of [['.gitignore', 'build/\\n'], ['bin/run', '#!/bin/sh\\nexit 0\\n']]) {
            if (!rows.some(row => row.path === path && row.selector === 'file' && row.complete && row.content === content)) {
              throw new Error('Missing exact whole-file content for ' + path + ': ' + JSON.stringify(rows))
            }
          }
          if (rows.some(row => row.path === '.env' && typeof row.content === 'string')) throw new Error('Refused file was disclosed')
        }
        next = steps.next(feedback)
      }
    }
  }`)() as AgentDefinition['handleSteps']
  // Make the fixture denial explicit instead of assuming a sandbox policy
  // on this otherwise unrestricted SDK client.
  const result = await client(fileLister, (path) => ({
    status: path === '.env' ? 'blocked' : 'allow',
  })).run({
    // The fixture never delegates; avoid provisioning model routes for children
    // that SDK setup resolves eagerly even though the scripted turn won't spawn them.
    agent: {
      ...generalAgent,
      model: 'offline-fixture',
      spawnableAgents: [],
      handleSteps,
    } as AgentDefinition,
    prompt: 'Verify the scoped bootstrap.',
    params: {
      filePaths: [
        '.gitignore',
        'bin/run',
        'service.v2',
        '.env',
        'not-found',
        '../escape',
      ],
      directoryPaths: ['explicit.dir', 'bin/run'],
    },
  })
  expect(result.output).toMatchObject({
    type: 'structuredOutput',
    value: {
      summary: 'Offline fixture answer',
      preRead: {
        version: 1,
        status: 'partial',
        entries: expect.arrayContaining([
          { path: '.gitignore', requestedAs: 'file', status: 'read' },
          { path: 'bin/run', requestedAs: 'file', status: 'read' },
          {
            path: 'service.v2',
            requestedAs: 'file',
            status: 'inventoried',
            reason: 'legacy_directory',
          },
          {
            path: 'explicit.dir',
            requestedAs: 'directory',
            status: 'inventoried',
          },
          {
            path: 'bin/run',
            requestedAs: 'directory',
            status: 'omitted',
            reason: 'not_a_directory',
          },
          {
            path: '.env',
            requestedAs: 'file',
            status: 'omitted',
            reason: 'blocked',
          },
          {
            path: 'not-found',
            requestedAs: 'file',
            status: 'omitted',
            reason: 'not_found',
          },
          {
            path: '../escape',
            requestedAs: 'file',
            status: 'omitted',
            reason: 'outside_project',
          },
        ]),
      },
    },
  })
})
