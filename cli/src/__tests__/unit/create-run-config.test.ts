import { IndexManager } from '@codebuff/indexer'
import * as sdk from '@openbuff/sdk'
import { describe, test, expect, mock, spyOn } from 'bun:test'

import * as project from '../../project-files'
import * as watcher from '../../utils/index-workspace-watcher'
import { createEventHandlerState } from '../../utils/create-event-handler-state'
import { createMessageUpdater } from '../../utils/message-updater'
import { createStreamController } from '../../hooks/stream-state'

import {
  buildHarnessApprovalPrompt,
  createCliFileFilter,
  createRunConfig,
  isSensitiveFile,
  isEnvTemplateFile,
} from '../../utils/create-run-config'

test('private mutation observations are composed with and cannot disable index invalidation', () => {
  const markPathsChanged = mock(() => {})
  const index = spyOn(IndexManager, 'getInstance').mockReturnValue({ markPathsChanged } as unknown as IndexManager)
  const root = spyOn(project, 'getProjectRoot').mockReturnValue(process.cwd())
  const workspaceWatcher = spyOn(watcher, 'ensureIndexWorkspaceWatcher').mockImplementation(() => {})
  let indexingEnabled = true
  const provider = spyOn(sdk, 'loadProviderConfigSync').mockImplementation(() => ({
    config: { indexing: { enabled: indexingEnabled }, sandbox: { mode: 'unrestricted' } },
  }) as ReturnType<typeof sdk.loadProviderConfigSync>)
  try {
    const logger = { debug() {}, info() {}, warn() {}, error() {} }
    const onRootRunRegistered = mock((_runId: string) => {})
    const onFilesystemMutation = mock((_event: sdk.FilesystemMutationEvent) => { throw new Error('private evidence unavailable') })
    const eventHandlerState = createEventHandlerState({
      streamRefs: createStreamController(), setStreamingAgents() {}, setStreamStatus() {},
      setContextWindowUsage() {}, setCompactionNotice() {}, aiMessageId: 'fixture',
      updater: createMessageUpdater('fixture', () => {}), hasReceivedContentRef: { current: false },
      addActiveSubagent() {}, removeActiveSubagent() {}, agentMode: 'DEFAULT',
      setHasReceivedPlanResponse() {}, logger, setIsRetrying() {},
    })
    const config = createRunConfig({ logger, agent: 'base2', prompt: 'Fixture', content: undefined,
      previousRunState: null, agentDefinitions: [], eventHandlerState, signal: new AbortController().signal,
      onRootRunRegistered, onFilesystemMutation,
    })
    const event: sdk.FilesystemMutationEvent = {
      toolName: 'edit_transaction', callId: 'call', operationId: 'operation', workspaceRevision: 1,
      workspaceSnapshotId: 'snapshot', actions: [
        { action: 'move', path: 'old.ts', destinationPath: 'new.ts', beforeHash: null, afterHash: null },
      ],
    }
    config.onRootRunRegistered?.('registered-root')
    config.onFilesystemMutation(event)
    expect(onRootRunRegistered).toHaveBeenCalledWith('registered-root')
    expect(onFilesystemMutation).toHaveBeenCalledWith(event)
    expect(markPathsChanged).toHaveBeenCalledWith({ changedPaths: ['new.ts'], deletedPaths: ['old.ts'], complete: true, revision: 1 })
    indexingEnabled = false
    config.onFilesystemMutation(event)
    expect(onFilesystemMutation).toHaveBeenCalledTimes(2)
    expect(markPathsChanged).toHaveBeenCalledTimes(1)
  } finally {
    provider.mockRestore()
    workspaceWatcher.mockRestore()
    root.mockRestore()
    index.mockRestore()
  }
})

describe('buildHarnessApprovalPrompt', () => {
  test('uses high-risk header and preserves Allow once label', () => {
    const prompt = buildHarnessApprovalPrompt({
      action: 'workspace-delete',
      target: 'git clean -fd',
      reason: 'Deletes untracked files.',
      risk: 'high',
    })

    expect(prompt.header).toBe('High-risk action')
    expect(prompt.question).toContain('Allow workspace-delete: git clean -fd?')
    expect(prompt.question).toContain(
      'This may destroy data, deploy, or run eval code.',
    )
    expect(prompt.options[0]?.label).toBe('Allow once')
    expect(prompt.options[0]?.description).toContain('High impact')
    expect(prompt.options[1]?.label).toBe('Deny')
    expect(prompt.options[1]?.description).toBe(
      'Block this command and continue without running it.',
    )
    expect(prompt.multiSelect).toBe(false)
  })

  test('uses routine Confirm action header and single-use framing', () => {
    const prompt = buildHarnessApprovalPrompt({
      action: 'dependency-install',
      target: 'bun add zod',
      reason: 'Installs a package.',
      risk: 'routine',
    })

    expect(prompt.header).toBe('Confirm action')
    expect(prompt.question).toBe('Allow dependency-install?\nbun add zod')
    expect(prompt.options[0]?.label).toBe('Allow once')
    expect(prompt.options[0]?.description).toContain(
      'Routine classified action; single-use for this exact target.',
    )
  })

  test('truncates long targets in the displayed question only', () => {
    const longTarget = `git restore ${'a'.repeat(250)}`
    const prompt = buildHarnessApprovalPrompt({
      action: 'workspace-delete',
      target: longTarget,
      reason: 'Restores worktree files.',
      risk: 'high',
    })

    expect(prompt.question.includes(longTarget)).toBe(false)
    expect(prompt.question).toContain('…')
    expect(prompt.question.length).toBeLessThan(
      `This may destroy data, deploy, or run eval code.\nAllow workspace-delete: ${longTarget}?`
        .length,
    )
  })
})

describe('isSensitiveFile', () => {
  test.each([
    // Env files (blocked)
    ['.env', true],
    ['.env.local', true],
    ['config/.env.production', true],

    // Env templates (allowed)
    ['.env.example', false],
    ['.env.sample', false],
    ['.env.template', false],

    // Sensitive extensions
    ['private.pem', true],
    ['server.key', true],
    ['cert.p12', true],
    ['app.keystore', true],
    ['server.crt', false],
    ['server.cer', false],

    // Sensitive basenames
    ['.htpasswd', true],
    ['.netrc', true],
    ['credentials', true],
    ['Credentials', true],
    ['.npmrc', true],
    ['.NPMRC', true],
    ['.yarnrc.yml', true],
    ['.yarnrc', true],
    ['auth.json', true],
    ['terraform.tfvars', true],

    // SSH keys (prefix pattern)
    ['id_rsa', true],
    ['id_ed25519', true],
    ['id_rsa_github', true],
    ['id_rsa.pub', false], // public keys allowed

    // Credentials suffix pattern
    ['aws_credentials', true],
    ['db_credentials', true],

    // Substring patterns
    ['kubeconfig', true],
    ['my-kubeconfig.yaml', false],
    ['kubeconfig-example.yaml', false],
    ['terraform.tfstate.example', false],
    ['terraform.tfstate', true],
    ['prod.tfstate.backup', true],

    // Non-sensitive (should NOT be blocked)
    ['package.json', false],
    ['README.md', false],
    ['src/index.ts', false],
    ['.envrc', true],
    ['.ENV.LOCAL', true],
    ['.aws/config', true],
    ['.docker/config.json', true],
    ['config\\\\.kube\\\\config', true],
    ['gcloud_credentials.json', true],
    ['credentials.ts', false],
    ['terraform.tf', false],
    ['kube-config.ts', false],
  ])('%s → %s', (file, expected) => {
    expect(isSensitiveFile(file)).toBe(expected)
  })
})

describe('CLI file view admission', () => {
  test('unrestricted disk reads have no custom filter to disable native tools', () => {
    expect(createCliFileFilter('unrestricted')).toBeUndefined()
  })

  test('project reads retain credential restrictions and permit public source and examples', () => {
    const filter = createCliFileFilter('project')!
    for (const file of ['.env', '.ENV.LOCAL', '.aws/config', '.docker/config.json', 'private.key', '.yarnrc', 'config/.YARNRC.YML'])
      expect(filter(file)).toEqual({ status: 'blocked' })
    for (const file of ['server.crt', 'kubeconfig-example.yaml', 'terraform.tfstate.example'])
      expect(filter(file)).toEqual({ status: 'allow' })
    expect(filter('config/.env.example')).toEqual({ status: 'allow-example' })
    expect(filter('config\\\\.ENV.EXAMPLE')).toEqual({ status: 'allow-example' })
  })
})

describe('isEnvTemplateFile', () => {
  test.each([
    ['.env.example', true],
    ['.env.sample', true],
    ['.env.template', true],
    ['config/.env.example', true],
    ['.env', false],
    ['.env.local', false],
    ['package.json', false],
  ])('%s → %s', (file, expected) => {
    expect(isEnvTemplateFile(file)).toBe(expected)
  })
})
