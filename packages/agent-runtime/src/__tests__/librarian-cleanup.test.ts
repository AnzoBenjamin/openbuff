import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { TEST_AGENT_RUNTIME_IMPL } from '@codebuff/common/testing/impl/agent-runtime'
import { getInitialSessionState } from '@codebuff/common/types/session-state'
import { createBase2 } from '../../../../agents/base2/base2'
import { resolveModelSpawnCatalog } from '../templates/prompts'
import {
  bindLibrarianCloneAdapter,
  finalizeOwnedLibrarianClone,
  normalizeLibrarianRepoUrl,
  prepareOwnedLibrarianClone,
  type LibrarianCloneAdapter,
  type LibrarianCloneRequest,
} from '../tools/handlers/tool/spawn-agent-librarian-custody'
import { executeSubagent } from '../tools/handlers/tool/spawn-agent-utils'
import { inheritPlanLineage } from '../tools/plan-mode-guard'
import { mockFileContext } from './test-utils'

import type { AgentTemplate } from '@codebuff/common/types/agent-template'

const source = 'https://github.com/Acme/Repo.git/'
const canonicalSource = 'https://github.com/acme/repo'
const fixtures = new Set<string>()
afterEach(() => {
  for (const directory of fixtures) rmSync(directory, { recursive: true, force: true })
  fixtures.clear()
})

function options() {
  return {
    startAgentRun: async () => 'librarian-fixture',
    agentId: 'librarian-fixture',
    repoUrl: source,
    planOnly: false,
    joinedInProcess: true,
    signal: new AbortController().signal,
  }
}

function positive(request: LibrarianCloneRequest) {
  return {
    ...request,
    settlement: 'confirmed',
    checkout: 'confirmed',
    executionStatus: { version: 1, source: 'host', kind: 'exited', exitCode: 0 },
  }
}

function markCheckout(request: LibrarianCloneRequest) {
  fixtures.add(dirname(request.cloneDir))
  mkdirSync(join(request.cloneDir, '.git'))
  writeFileSync(join(request.cloneDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
}

function fake(adapter: LibrarianCloneAdapter) {
  const opts = options()
  bindLibrarianCloneAdapter(opts.startAgentRun, adapter)
  return opts
}

const answered = {
  type: 'structuredOutput',
  value: { status: 'answered', answer: 'Fixture answer', relevantFiles: [], cloneDir: '/tmp/spoof', cloneRetained: true },
}

function git(cwd: string, ...argv: string[]) {
  const result = spawnSync('git', argv, {
    cwd,
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
  })
  if (result.status !== 0) throw new Error(`git ${argv[0]} failed: ${result.stderr}`)
  return result.stdout
}

function template(id: string): AgentTemplate {
  return {
    id, displayName: id, toolNames: [], spawnableAgents: [], mcpServers: {},
    systemPrompt: '', instructionsPrompt: '', stepPrompt: '',
    inputSchema: {}, includeMessageHistory: false, inheritParentSystemPrompt: false,
    outputMode: 'last_message',
  }
}

describe('Librarian clone custody', () => {
  test('canonicalizes only a GitHub public HTTPS repository identity', () => {
    expect(normalizeLibrarianRepoUrl(source)).toBe(canonicalSource)
    expect(normalizeLibrarianRepoUrl(canonicalSource + '/')).toBe(canonicalSource)
    expect(normalizeLibrarianRepoUrl(canonicalSource)).toBe(canonicalSource)
    for (const url of [null, 'http://github.com/a/b', 'file:///tmp/repo', 'git@github.com:a/b', 'https://github.com.evil.example/a/b', 'https://x@github.com/a/b', 'https://github.com:443/a/b', 'https://github.com/a/..', 'https://github.com/a/%2e', 'https://github.com/./b', 'https://github.com/a/b?query', 'https://github.com/a/b#fragment', 'https://github.com/a/b//', 'https://github.com/a/b\n', 'https://github.com/a/.git', 'https://github.com/a/b.git.git', 'https://github.com/a/b/tree/main']) {
      expect(normalizeLibrarianRepoUrl(url)).toBeUndefined()
    }
  })

  test('the shipped PLAN catalog has read-only researchers; even an advertised librarian cannot invoke a bound adapter', async () => {
    const plan = createBase2('default', { planOnly: true })
    const agentTemplates = Object.fromEntries(
      (plan.spawnableAgents ?? []).map((id) => [id, template(id)]),
    )
    const catalog = await resolveModelSpawnCatalog({
      ...TEST_AGENT_RUNTIME_IMPL, agentTemplates,
      spawnableAgents: plan.spawnableAgents ?? [],
      spawnableAgentToolMode: plan.spawnableAgentToolMode,
    } as Parameters<typeof resolveModelSpawnCatalog>[0])
    expect(catalog.bySelector.has('researcher-docs')).toBe(true)
    expect(catalog.bySelector.has('researcher-web')).toBe(true)
    const child = catalog.bySelector.get('librarian')?.agentTemplate ?? template('librarian')
    let invoked = 0
    const { startAgentRun, signal } = fake(async () => { invoked++; throw new Error('must not invoke') })
    const parent = getInitialSessionState(mockFileContext).mainAgentState
    const agentState = getInitialSessionState(mockFileContext).mainAgentState
    agentState.agentId = 'librarian-fixture'
    const result = await executeSubagent({
      ...TEST_AGENT_RUNTIME_IMPL, startAgentRun, signal, agentState, parentAgentState: parent,
      agentTemplate: inheritPlanLineage({ child, parent: { programmaticConfig: plan.programmaticConfig } }),
      ancestorRunIds: [], onResponseChunk() {}, fileContext: mockFileContext,
      spawnParams: { repoUrl: source, retainClone: true },
    } as unknown as Parameters<typeof executeSubagent>[0])
    expect(invoked).toBe(0)
    expect(result.output).toMatchObject({ value: { status: 'failed', cloneRetained: false, cloneStatus: 'refused', error: expect.stringContaining('researcher-web') } })
  })

  test('no adapter or unjoined/supervised work is unavailable without allocation', async () => {
    const absent = await prepareOwnedLibrarianClone(options())
    expect(absent).toMatchObject({ status: 'unavailable', custody: 'not-created' })
    const unjoined = await prepareOwnedLibrarianClone({
      ...fake(async () => { throw new Error('must not invoke') }), joinedInProcess: false,
    })
    expect(unjoined).toMatchObject({ status: 'unavailable', custody: 'not-created' })
  })

  test.each([
    ['absent', () => undefined, 'unconfirmed'],
    ['unknown schema', (r: LibrarianCloneRequest) => ({ ...positive(r), schemaVersion: 2 }), 'unconfirmed'],
    ['wrong directory', (r: LibrarianCloneRequest) => ({ ...positive(r), cloneDir: join(r.cloneDir, 'other') }), 'unconfirmed'],
    ['wrong repo', (r: LibrarianCloneRequest) => ({ ...positive(r), repoUrl: canonicalSource + '2' }), 'unconfirmed'],
    ['legacy exit zero', (r: LibrarianCloneRequest) => ({ ...positive(r), executionStatus: { kind: 'exited', version: 1, source: 'legacy-exit-code', exitCode: 0 } }), 'unconfirmed'],
    ['refused', (r: LibrarianCloneRequest) => ({ ...positive(r), executionStatus: { kind: 'refused', version: 1 } }), 'refused'],
    ['cancelled', (r: LibrarianCloneRequest) => ({ ...positive(r), executionStatus: { kind: 'cancelled', version: 1 } }), 'cancelled'],
    ['nonzero', (r: LibrarianCloneRequest) => ({ ...positive(r), executionStatus: { kind: 'exited', version: 1, source: 'host', exitCode: 1 } }), 'failed'],
  ] as const)('%s never becomes a retainable clone', async (_label, response, status) => {
    const prepare = await prepareOwnedLibrarianClone(fake(async (request) => {
      markCheckout(request)
      return response(request)
    }))
    expect(prepare.status).toBe(status)
    const result = await finalizeOwnedLibrarianClone(prepare, answered, { retain: true })
    expect(result.value).toMatchObject({ status: 'failed', cloneDir: '', cloneRetained: false, cloneStatus: status })
  })

  test('a matching executed result still requires checkout evidence on disk', async () => {
    const prepare = await prepareOwnedLibrarianClone(fake(async (request) => {
      fixtures.add(dirname(request.cloneDir))
      return positive(request)
    }))
    expect(prepare.status).toBe('unconfirmed')
  })

  test('concurrent approvals allocate distinct owned directories and join default cleanup', async () => {
    const seen: LibrarianCloneRequest[] = []
    const opts = fake(async (request) => {
      markCheckout(request)
      seen.push(request)
      return positive(request)
    })
    const firstActor = options().agentId
    const preparations = await Promise.all([
      prepareOwnedLibrarianClone(opts),
      prepareOwnedLibrarianClone({ ...opts, agentId: `${firstActor}-second` }),
    ])
    expect(new Set(seen.map((r) => r.cloneDir)).size).toBe(2)
    expect(seen.map((r) => r.repoUrl)).toEqual([canonicalSource, canonicalSource])
    for (const prepare of preparations) {
      expect(prepare.status).toBe('ready')
      const result = await finalizeOwnedLibrarianClone(prepare, answered, { retain: false })
      expect(result.value).toMatchObject({ status: 'answered', cloneStatus: 'completed', cloneCustody: 'cleaned', cloneDir: '', cloneRetained: false })
    }
    expect(seen.every((r) => !existsSync(dirname(r.cloneDir)))).toBe(true)
  })

  test('replacement/symlink and forged output paths are never removed or marked retained', async () => {
    const unowned = mkdtempSync('/tmp/openbuff-librarian-control-')
    fixtures.add(unowned)
    writeFileSync(join(unowned, 'sentinel'), 'not ours')
    let checkoutDir = ''
    const prepare = await prepareOwnedLibrarianClone(fake(async (request) => {
      markCheckout(request)
      checkoutDir = request.cloneDir
      return positive(request)
    }))
    expect(prepare.status).toBe('ready')
    renameSync(checkoutDir, `${checkoutDir}-moved`)
    symlinkSync(unowned, checkoutDir)
    const result = await finalizeOwnedLibrarianClone(prepare, answered, { retain: true })
    expect(result.value).toMatchObject({ status: 'failed', cloneStatus: 'unconfirmed', cloneCustody: 'unconfirmed', cloneDir: '', cloneRetained: false })
    expect(existsSync(join(unowned, 'sentinel'))).toBe(true)
    expect(existsSync(`${checkoutDir}-moved`)).toBe(true)
  })

  test('both parent cancellation after clone and missing answer suppress requested retention', async () => {
    for (const cancelled of [true, false]) {
      let checkoutDir = ''
      const prepare = await prepareOwnedLibrarianClone(fake(async (request) => {
        markCheckout(request)
        checkoutDir = request.cloneDir
        return positive(request)
      }))
      const result = await finalizeOwnedLibrarianClone(prepare, cancelled ? answered : undefined, { retain: true, signal: cancelled ? AbortSignal.abort() : undefined })
      expect(result.value).toMatchObject({ status: 'failed', cloneCustody: 'cleaned', cloneDir: '', cloneRetained: false })
      expect(existsSync(checkoutDir)).toBe(false)
    }
  })

  test('an owned local Git fixture retains precisely the host-issued checkout without network', async () => {
    const local = mkdtempSync('/tmp/openbuff-lib-source-')
    fixtures.add(local)
    git(local, 'init', '--quiet')
    const prepare = await prepareOwnedLibrarianClone(fake(async (request) => {
      fixtures.add(dirname(request.cloneDir))
      git(local, 'clone', '--quiet', '--no-local', '--depth', '1', `file://${local}`, request.cloneDir)
      return positive(request)
    }))
    expect(prepare.status).toBe('ready')
    if (prepare.status !== 'ready') return
    const result = await finalizeOwnedLibrarianClone(prepare, answered, { retain: true })
    expect(result.value).toMatchObject({ status: 'answered', cloneStatus: 'completed', cloneCustody: 'retained', cloneDir: prepare.receipt.cloneDir, cloneRetained: true })
    expect(existsSync(join(prepare.receipt.cloneDir, '.git', 'HEAD'))).toBe(true)
  })
})
