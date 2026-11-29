import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  clearProviderConfigCacheForTest,
  loadProviderConfigSync,
} from '@openbuff/sdk'
import React, { useState } from 'react'

import { initializeThemeStore } from '../../hooks/use-theme'
import { getProjectRoot, setProjectRoot } from '../../project-files'
import {
  buildCustomProviderSetupDraft,
  getKnownModelOptions,
  handleOpenbuffProviderCommand,
} from '../../utils/openbuff-provider'
import {
  buildRouteEdit,
  providerEditDependencies,
  type ProviderEditIntent,
  type ProviderEditOutcome,
  type ProviderEditReview,
} from '../../utils/provider-setup'
import {
  ProviderEditScreen,
  ProviderSetupModelScreen,
} from '../provider-edit-screen'

initializeThemeStore()
const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test

async function mount(node: React.ReactNode) {
  const { testRender } = await import('@opentui/react/test-utils')
  let screen!: Awaited<ReturnType<typeof testRender>>
  await React.act(async () => {
    screen = await testRender(node, { width: 95, height: 22 })
  })
  return {
    ...screen,
    key: async (name: 'enter' | 'escape' | 'down') => {
      await React.act(async () => {
        if (name === 'enter') screen.mockInput.pressEnter()
        else if (name === 'escape') {
          screen.mockInput.pressEscape()
          await Bun.sleep(120)
        } else screen.mockInput.pressArrow('down')
      })
      await screen.renderOnce()
    },
    unmount: async () => {
      await React.act(async () => screen.renderer.destroy())
    },
  }
}

function fakeProject() {
  const root = mkdtempSync(join(tmpdir(), 'openbuff-provider-review-'))
  const cwd = join(root, 'project')
  const globalDir = join(root, 'config')
  mkdirSync(cwd)
  mkdirSync(globalDir)
  const savedCwd = process.cwd()
  let savedRoot = savedCwd
  try {
    savedRoot = getProjectRoot()
  } catch {
    /* Project setup is not initialized in this renderer. */
  }
  const savedDir = process.env.OPENBUFF_CONFIG_DIR
  const savedSelection = process.env.OPENBUFF_PROVIDER_CONFIG
  process.env.OPENBUFF_CONFIG_DIR = globalDir
  delete process.env.OPENBUFF_PROVIDER_CONFIG
  process.chdir(cwd)
  setProjectRoot(cwd)
  clearProviderConfigCacheForTest()
  return {
    root,
    cwd,
    globalDir,
    dispose() {
      process.chdir(savedCwd)
      setProjectRoot(savedRoot)
      if (savedDir === undefined) delete process.env.OPENBUFF_CONFIG_DIR
      else process.env.OPENBUFF_CONFIG_DIR = savedDir
      if (savedSelection === undefined)
        delete process.env.OPENBUFF_PROVIDER_CONFIG
      else process.env.OPENBUFF_PROVIDER_CONFIG = savedSelection
      clearProviderConfigCacheForTest()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

renderTest(
  'first-run custom provider and selected model reach a pinned file only after an awaited review',
  async () => {
    const fixture = fakeProject()
    const explicit = join(fixture.root, 'active.json')
    const project = join(fixture.cwd, 'openbuff.json')
    const policy = {
      sandbox: { mode: 'project' },
      approvalMode: 'strict',
      adaptiveReasoning: false,
    }
    writeFileSync(explicit, JSON.stringify(policy))
    writeFileSync(project, '{"maxAgentSteps":12}')
    process.env.OPENBUFF_PROVIDER_CONFIG = explicit
    const draft = buildCustomProviderSetupDraft({
      id: 'local',
      type: 'openai-compatible',
      baseURL: 'http://localhost:11434/v1',
      models: ['offline'],
    })
    const outcomes: ProviderEditOutcome[] = []
    let finish!: () => void
    let previews = 0
    const dependencies = {
      ...providerEditDependencies,
      preview: (
        intent: ProviderEditIntent,
        target: Parameters<typeof providerEditDependencies.preview>[1],
      ) => {
        previews++
        return new Promise<ProviderEditReview>((resolve) => {
          finish = () =>
            resolve(providerEditDependencies.preview(intent, target))
        })
      },
    }
    function Setup() {
      const [intent, setIntent] = useState<ProviderEditIntent | null>(null)
      return intent ? (
        <ProviderEditScreen
          intent={intent}
          dependencies={dependencies}
          onBack={() => setIntent(null)}
          onApplied={(result) => {
            outcomes.push(result)
            setIntent(null)
          }}
        />
      ) : (
        <ProviderSetupModelScreen
          draft={draft}
          onSelect={setIntent}
          onBack={() => {}}
        />
      )
    }
    let screen: Awaited<ReturnType<typeof mount>> | undefined
    try {
      screen = await mount(<Setup />)
      await screen.key('down')
      await screen.key('enter')
      expect(screen.captureCharFrame()).toContain(
        'Explicit active config (pinned)',
      )
      await screen.key('enter')
      await screen.key('enter')
      expect(previews).toBe(1)
      expect(screen.captureCharFrame()).toContain('Previewing')
      expect(JSON.parse(readFileSync(explicit, 'utf8'))).toEqual(policy)
      await screen.key('escape')
      await React.act(async () => finish())
      await screen.renderOnce()
      expect(screen.captureCharFrame()).toContain(
        'Choose configuration destination',
      )
      expect(screen.captureCharFrame()).not.toContain('Review provider change')
      await screen.key('enter')
      await React.act(async () => finish())
      await screen.renderOnce()
      expect(screen.captureCharFrame()).toContain('Review provider change')
      expect(screen.captureCharFrame()).toContain(explicit)
      expect(outcomes).toHaveLength(0)
      await screen.key('enter')
      expect(outcomes).toEqual([{ path: explicit, status: 'effective' }])
      expect(JSON.parse(readFileSync(explicit, 'utf8'))).toMatchObject({
        ...policy,
        defaultModel: 'local/offline',
        providers: { local: { models: ['offline'] } },
      })
      expect(readFileSync(project, 'utf8')).toBe('{"maxAgentSteps":12}')
      expect(existsSync(join(fixture.globalDir, 'openbuff.json'))).toBe(false)
      expect(
        loadProviderConfigSync({ cwd: fixture.cwd }).config.defaultModel,
      ).toBe('local/offline')
    } finally {
      await screen?.unmount()
      fixture.dispose()
    }
  },
)

renderTest(
  'reviewed model edits do not copy inherited providers, label shadowing, and reject stale saves',
  async () => {
    const fixture = fakeProject()
    const global = join(fixture.globalDir, 'openbuff.json')
    const project = join(fixture.cwd, 'openbuff.json')
    const globalConfig = {
      providers: {
        local: { baseURL: 'http://localhost:11434/v1', models: ['a', 'b'] },
      },
    }
    const projectConfig = {
      defaultModel: 'local/a',
      sandbox: { mode: 'project' },
    }
    writeFileSync(global, JSON.stringify(globalConfig))
    writeFileSync(project, JSON.stringify(projectConfig))
    const intent = buildRouteEdit({ type: 'default' }, 'local/b')
    const outcomes: ProviderEditOutcome[] = []
    let screen: Awaited<ReturnType<typeof mount>> | undefined
    try {
      screen = await mount(
        <ProviderEditScreen
          intent={intent}
          onBack={() => {}}
          onApplied={(result) => outcomes.push(result)}
        />,
      )
      await screen.key('enter')
      expect(screen.captureCharFrame()).toContain('shadowed')
      writeFileSync(
        global,
        JSON.stringify({ ...globalConfig, adaptiveReasoning: false }),
      )
      await screen.key('enter')
      expect(outcomes).toHaveLength(0)
      expect(screen.captureCharFrame()).toContain(
        'Stale provider configuration revision',
      )
      await screen.key('escape')
      expect(screen.captureCharFrame()).toContain(
        'Choose configuration destination',
      )
      await screen.key('enter')
      expect(screen.captureCharFrame()).toContain('Review provider change')
      await screen.key('enter')
      expect(outcomes).toEqual([{ path: global, status: 'shadowed' }])
      expect(JSON.parse(readFileSync(project, 'utf8'))).toEqual(projectConfig)
      await screen.unmount()
      screen = await mount(
        <ProviderEditScreen
          intent={intent}
          preferredScope="project"
          onBack={() => {}}
          onApplied={(result) => outcomes.push(result)}
        />,
      )
      await screen.key('enter')
      await screen.key('enter')
      expect(outcomes.at(-1)).toEqual({ path: project, status: 'effective' })
      expect(JSON.parse(readFileSync(project, 'utf8'))).toEqual({
        ...projectConfig,
        defaultModel: 'local/b',
      })
      expect(
        loadProviderConfigSync({ cwd: fixture.cwd }).config.defaultModel,
      ).toBe('local/b')
    } finally {
      await screen?.unmount()
      fixture.dispose()
    }
  },
)

renderTest(
  'choosing a discovered model adds its raw ID and activates the route together',
  async () => {
    const fixture = fakeProject()
    const file = join(fixture.globalDir, 'openbuff.json')
    const config = {
      providers: {
        gateway: {
          baseURL: 'https://fixture.invalid/v1',
          models: [],
          apis: ['responses'],
        },
      },
      sandbox: { mode: 'project' },
    }
    writeFileSync(file, JSON.stringify(config))
    const option = {
      model: 'gateway/catalog/model#responses',
      providerId: 'gateway',
      providerModelId: 'catalog/model',
      discovered: true,
    }
    const intent = buildRouteEdit(
      { type: 'default' },
      option.model,
      'low',
      option,
    )
    const outcomes: ProviderEditOutcome[] = []
    let screen: Awaited<ReturnType<typeof mount>> | undefined
    try {
      screen = await mount(
        <ProviderEditScreen
          intent={intent}
          onBack={() => {}}
          onApplied={(result) => outcomes.push(result)}
        />,
      )
      await screen.key('enter')
      expect(screen.captureCharFrame()).toContain('Review provider change')
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(config)
      await screen.key('enter')
      expect(outcomes).toEqual([{ path: file, status: 'effective' }])
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
        defaultModel: option.model,
        defaultReasoningEffort: 'low',
        sandbox: config.sandbox,
        providers: {
          gateway: { models: ['catalog/model'], apis: ['responses'] },
        },
      })
      expect(getKnownModelOptions().map(({ model }) => model)).toEqual([
        'gateway/catalog/model',
      ])
    } finally {
      await screen?.unmount()
      fixture.dispose()
    }
  },
)

renderTest(
  'account and named-route slash intents remain inert until reviewed and apply only their fields',
  async () => {
    const fixture = fakeProject()
    const global = join(fixture.globalDir, 'openbuff.json')
    const providers = {
      p: {
        type: 'openai-compatible',
        baseURL: 'https://fixture.invalid/v1',
        models: ['m'],
      },
    }
    writeFileSync(
      global,
      JSON.stringify({ providers, adaptiveReasoning: false }),
    )
    let screen: Awaited<ReturnType<typeof mount>> | undefined
    try {
      const account = await handleOpenbuffProviderCommand(
        'account set p work OPENBUFF_MISSING_FIXTURE_WORK_KEY team --scope global',
      )
      expect(account.edit?.scope).toBe('global')
      expect(
        JSON.parse(readFileSync(global, 'utf8')).providers.p.accounts,
      ).toBeUndefined()
      screen = await mount(
        <ProviderEditScreen
          intent={account.edit!.intent}
          preferredScope={account.edit?.scope}
          onBack={() => {}}
          onApplied={() => {}}
        />,
      )
      await screen.key('enter')
      expect(screen.captureCharFrame()).toContain(
        'OPENBUFF_MISSING_FIXTURE_WORK_KEY is missing',
      )
      await screen.key('enter')
      await screen.unmount()
      const routes = await handleOpenbuffProviderCommand(
        'route set work p/m,,work --scope global',
      )
      expect(JSON.parse(readFileSync(global, 'utf8')).routes).toBeUndefined()
      screen = await mount(
        <ProviderEditScreen
          intent={routes.edit!.intent}
          preferredScope={routes.edit?.scope}
          onBack={() => {}}
          onApplied={() => {}}
        />,
      )
      await screen.key('enter')
      expect(screen.captureCharFrame()).toContain('work')
      await screen.key('enter')
      expect(JSON.parse(readFileSync(global, 'utf8'))).toMatchObject({
        adaptiveReasoning: false,
        providers: {
          p: {
            accounts: {
              work: {
                apiKeyEnv: 'OPENBUFF_MISSING_FIXTURE_WORK_KEY',
                quotaGroup: 'team',
              },
            },
          },
        },
        routes: {
          work: {
            candidates: [{ provider: 'p', model: 'm', account: 'work' }],
          },
        },
      })
    } finally {
      await screen?.unmount()
      fixture.dispose()
    }
  },
)
