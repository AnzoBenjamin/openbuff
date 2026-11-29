import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  applyProviderConfigPatch,
  captureAmbientHostInputs,
  createProviderPresetConfig,
  discoverProviderModels,
  getCapturedProviderConfig,
  getChatGptOAuthCredentials,
  getConfigDir,
  getProviderConfigEditTargets,
  loadHostConfigSnapshot,
  nodeConfigReadFs,
  previewProviderConfigPatch,
  probeProviderRoute,
  removeProviderCredential,
  resolveConfiguredAgentModel,
  resolveConfiguredProviderModel,
  resolveConfiguredProviderModelMetadata,
  resolveProviderRoutePlan,
  saveProviderCredential,
} from '@openbuff/sdk'

import { getSystemProcessEnv } from '../utils/env'
import { findGitRoot } from '../utils/git'

import type { ProviderCommandArgs } from './provider-command-args'
import type { LoadedProviderConfig, ModelDiscoveryFetch, ProviderConfigPatch, ProviderRouteTarget } from '@openbuff/sdk'

export type RunProviderCommandDeps = {
  env?: NodeJS.ProcessEnv
  write?: (line: string) => void
  readKey?: () => Promise<string>
  fetch?: ModelDiscoveryFetch
  signal?: AbortSignal
}

const availabilityOnly = 'Checks local configuration and credential availability only; no network request was made.'
const previewRef = 'obcred_00000000-0000-4000-8000-000000000000'
const printable = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, ' ')

function checkedId(raw: string, label: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(raw))
    throw new Error(`${label} must contain 1–128 letters, digits, dots, dashes, or underscores.`)
  return raw
}

export function parseProviderCandidate(raw: string): ProviderRouteTarget {
  if (raw.length > 4096) throw new Error('A route candidate is too long.')
  let value: unknown
  if (raw.startsWith('{')) {
    try { value = JSON.parse(raw) }
    catch { throw new Error('Invalid candidate JSON. Use provider/model or an object with provider, model, optional account and api.') }
  } else {
    const slash = raw.indexOf('/')
    value = { provider: raw.slice(0, Math.max(0, slash)), model: slash < 0 ? '' : raw.slice(slash + 1) }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['provider', 'model', 'api', 'account'].includes(key)))
    throw new Error('Invalid candidate. Only provider, model, account and api are accepted.')
  const target = value as Record<string, unknown>
  if (typeof target.provider !== 'string' || typeof target.model !== 'string' ||
      !/^[^\s\p{Cc}\p{Cf}]{1,1024}$/u.test(target.model) || target.model.startsWith('route:'))
    throw new Error('A candidate must name a concrete provider and model.')
  const api = target.api
  if (api !== undefined && api !== 'responses' && api !== 'chat-completions')
    throw new Error('A candidate API must be responses or chat-completions.')
  if (target.account !== undefined && typeof target.account !== 'string') throw new Error('Invalid candidate account.')
  return {
    provider: checkedId(target.provider, 'Provider ID'),
    model: target.model,
    ...(api && { api }),
    ...(typeof target.account === 'string' && { account: checkedId(target.account, 'Account ID') }),
  }
}

async function readProviderKeyFromStdin(): Promise<string> {
  // Do not accept a terminal key in cleartext or consume unrelated TUI input.
  if (process.stdin.isTTY) throw new Error('Redirect key stdin from a secure source, or use --key-env.')
  const buffer = Buffer.alloc(8194)
  let used = 0
  const timer = setTimeout(() => process.stdin.destroy(), 30_000)
  timer.unref()
  try {
    for await (const chunk of process.stdin) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (used + bytes.length > buffer.length) throw new Error('A single API key of at most 8192 bytes is required on stdin.')
      bytes.copy(buffer, used)
      used += bytes.length
    }
    const key = buffer.toString('utf8', 0, used).replace(/\r?\n$/, '')
    if (!key || key.length > 8192 || !/^[\x21-\x7e]+$/.test(key))
      throw new Error('A single nonempty API key, without whitespace, is required on stdin.')
    return key
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('A single')) throw error
    throw new Error('Could not read an API key from redirected stdin.')
  } finally {
    clearTimeout(timer)
    buffer.fill(0)
  }
}

function userConfigDirectory(cwd: string, env: NodeJS.ProcessEnv): string {
  return path.resolve(cwd, getConfigDir({
    OPENBUFF_CONFIG_DIR: env.OPENBUFF_CONFIG_DIR,
    XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
    APPDATA: env.APPDATA,
  }))
}

function openConfiguration(cwd: string, env: NodeJS.ProcessEnv) {
  const configDir = userConfigDirectory(cwd, env)
  const ambient = captureAmbientHostInputs({ cwd, projectRoot: cwd })
  return loadHostConfigSnapshot({
    fs: nodeConfigReadFs,
    inputs: {
      ...ambient,
      environment: env,
      home: { kind: 'path', path: env.HOME ?? os.homedir() },
      globals: { kind: 'directory', path: configDir },
      selection: env.OPENBUFF_PROVIDER_CONFIG
        ? { kind: 'explicit', required: true, path: env.OPENBUFF_PROVIDER_CONFIG }
        : { kind: 'discover' },
      trust: {
        ancestorConfig: env.OPENBUFF_TRUST_ANCESTOR_CONFIG === '1',
        projectReadableRoots: false,
        ...(env.OPENBUFF_TRUST_PROJECT_CONFIG === '1' && { projectConfig: 'trusted' as const }),
      },
    },
  })
}

function routeReadiness(loadedConfig: LoadedProviderConfig, env: NodeJS.ProcessEnv, model?: string, credentialStoreDir?: string) {
  let selected = model
  try { selected ??= resolveConfiguredAgentModel({ loadedConfig, agentId: 'base2' }) }
  catch { return { model: selected, ready: false, candidates: [] } }
  try {
    const plan = resolveProviderRoutePlan({ model: selected, loadedConfig })
    const candidates = plan.candidates.map(candidate => {
      const options = { model: candidate.model, target: candidate.target, loadedConfig }
      const metadata = resolveConfiguredProviderModelMetadata(options)
      const provider = metadata?.providerId ?? candidate.target?.provider
      let state: 'ready' | 'missing-credential' | 'not-configured' = 'not-configured'
      if (metadata) {
        try {
          if (metadata.provider.type === 'chatgpt-oauth') {
            const credential = getChatGptOAuthCredentials({ ...env, OPENBUFF_CONFIG_DIR: credentialStoreDir })
            state = credential && (credential.expiresAt > Date.now() || credential.refreshToken) ? 'ready' : 'missing-credential'
          } else {
            state = resolveConfiguredProviderModel({ ...options, env, credentialStoreDir }) ? 'ready' : 'not-configured'
          }
        } catch { state = 'missing-credential' }
      }
      return {
        ...(provider && { provider }),
        model: metadata?.providerModel ?? candidate.model,
        ...(candidate.target?.account && { account: candidate.target.account }),
        ...(metadata?.openAIApi && { api: metadata.openAIApi }),
        state,
      }
    })
    return { model: selected, ready: candidates.some(candidate => candidate.state === 'ready'), candidates }
  } catch { return { model: selected, ready: false, candidates: [] } }
}

/** Non-renderer management entry point. The default status is entirely local and read-only. */
export async function runProviderCommand(args: ProviderCommandArgs, deps: RunProviderCommandDeps = {}): Promise<number> {
  const env = deps.env ?? getSystemProcessEnv()
  const write = deps.write ?? (line => process.stdout.write(line + '\n'))
  const emit = (data: object, message: string) => write(args.json ? JSON.stringify(data) : printable(message))
  try {
    const invocation = path.resolve(args.cwd ?? process.cwd())
    if (!fs.statSync(invocation, { throwIfNoEntry: false })?.isDirectory())
      throw new Error('The provider command requires an existing --cwd directory.')
    const cwd = env.OPENBUFF_PROVIDER_CONFIG ? invocation : findGitRoot({ cwd: invocation }) ?? invocation
    const context = { cwd, env }
    if (args.action === 'status' || args.action === 'doctor') {
      const targets = getProviderConfigEditTargets(context)
      const capture = openConfiguration(cwd, env)
      if (capture.status !== 'complete') {
        emit({ action: args.action, ready: false, targets, error: 'Configuration could not be loaded.' }, 'Configuration could not be loaded. Check the selected file and its includes with /provider status.')
        return 1
      }
      const loaded = getCapturedProviderConfig(capture.snapshot)
      const route = routeReadiness(loaded, env, args.model, capture.snapshot.configDir)
      const sources = loaded.sourceFilePaths
      const detail = route.candidates.map(candidate => `${candidate.provider ?? 'unresolved'}/${candidate.model}${candidate.account ? ` [${candidate.account}]` : ''}: ${candidate.state}`)
      const providers = Object.entries(loaded.config.providers).map(([id, provider]) => ({
        id, type: provider.type, accounts: Object.keys(provider.accounts ?? {}),
      }))
      const routes = Object.keys(loaded.config.routes ?? {})
      let verification: object = { kind: 'local-only' }
      let checkMessage = availabilityOnly
      let checkFailed = false
      if (args.action === 'doctor' && args.catalog) {
        const provider = checkedId(args.catalog, 'Provider ID')
        const account = args.account ? checkedId(args.account, 'Account ID') : undefined
        try {
          const result = await discoverProviderModels({ providerId: provider, account, cache: false, loadedConfig: loaded, env,
            credentialStoreDir: capture.snapshot.configDir ?? null, fetch: deps.fetch ?? fetch,
            signal: deps.signal, timeoutMs: 10_000 })
          verification = { kind: 'catalog', provider, ...(account && { account }), models: result.models.length, partial: result.partial === true }
          checkMessage = `Catalog: ${result.models.length} models${result.partial ? ' (partial)' : ''}. Inference was not tested.`
          checkFailed = result.models.length === 0
        } catch {
          verification = { kind: 'catalog', provider, status: 'unavailable' }
          checkMessage = 'Catalog unavailable. The endpoint may not support discovery or the selected credential may be missing.'
          checkFailed = true
        }
      } else if (args.action === 'doctor' && args.inference) {
        const result = route.model ? await probeProviderRoute({ model: route.model, snapshot: capture.snapshot, signal: deps.signal }) : { status: 'refused', reason: 'unavailable-route' }
        verification = { kind: 'inference', ...result }
        checkMessage = result.status === 'verified' ? 'Inference succeeded with a fixed test prompt. Tool support was not tested.' : `Inference not verified: ${'reason' in result ? result.reason : result.status}.`
        checkFailed = result.status !== 'verified'
      }
      const summary = [
        `Model: ${route.model ?? 'not selected'}`, ...detail,
        `Config: ${sources.join(', ') || 'not found'}`,
        `Providers: ${providers.map(provider => provider.accounts.length ? `${provider.id} (${provider.accounts.join(', ')})` : provider.id).join(', ') || 'none'}`,
        ...(routes.length ? [`Named routes: ${routes.join(', ')}`] : []),
        ...(route.ready ? [] : ['No usable candidate. Run /setup or select a configured route.']),
        checkMessage,
      ].join('\n')
      write(args.json ? JSON.stringify({ action: args.action, ...route, sources, targets, providers, routes, verification }) : summary.split('\n').map(printable).join('\n'))
      return args.action === 'doctor' && (checkFailed || (!args.catalog && !args.inference && !route.ready)) ? 2 : 0
    }
    // Read and validate the editable owner document before any secret is read or written.
    const scope = args.scope
    const base = previewProviderConfigPatch({ ...context, scope, patch: [] })
    const effective = base.loaded.config
    const patch: Array<ProviderConfigPatch[number]> = []
    const set = (at: string[], value: unknown) => patch.push({ op: 'set', path: at, value })
    let credential: { providerId: string; baseURL: string; configDir: string } | undefined
    if (args.action === 'add') {
      const preset = createProviderPresetConfig(checkedId(args.preset, 'Preset ID'))
      for (const [provider, definition] of Object.entries(preset.providers)) {
        if (!args.replace && Object.hasOwn(effective.providers, provider)) throw new Error(`Provider ${provider} is already configured. Use --replace to replace its definition intentionally.`)
        if (args.replace && effective.providers[provider]?.accounts)
          throw new Error(`Provider ${provider} has named accounts. Edit its connector explicitly instead of replacing it with a preset.`)
        set(['providers', provider], definition)
      }
      if (args.setDefault && preset.defaultModel) set(['defaultModel'], preset.defaultModel)
    } else if (args.action === 'route') {
      const id = checkedId(args.routeId, 'Route ID')
      if (!args.replace && Object.hasOwn(effective.routes ?? {}, id)) throw new Error('That route already exists; use --replace to update it.')
      const candidates = args.candidates.map(parseProviderCandidate)
      if (candidates.length < 1 || candidates.length > 16) throw new Error('A route must have 1–16 candidates.')
      for (const target of candidates)
        if (!resolveConfiguredProviderModelMetadata({ model: `${target.provider}/${target.model}`, target, loadedConfig: base.loaded }))
          throw new Error(`Candidate ${target.provider}/${target.model} is not configured with that API or account.`)
      set(['routes', id], { candidates })
      if (args.setDefault) set(['defaultModel'], `route:${id}`)
    } else {
      const providerId = checkedId(args.providerId, 'Provider ID')
      const accountId = checkedId(args.accountId, 'Account ID')
      const provider = effective.providers[providerId]
      if (!provider || provider.type === 'chatgpt-oauth') throw new Error('Choose a configured API-key provider before adding an account.')
      if (!args.replace && Object.hasOwn(provider.accounts ?? {}, accountId)) throw new Error('That account already exists; use --replace to rotate or change its key reference.')
      if (args.keyStdin && scope === 'project') throw new Error('Stored keys require global or explicit user scope.')
      if (args.keyEnv && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(args.keyEnv)) throw new Error('Specify the variable name, not a key value.')
      if (!args.keyEnv && !args.keyStdin) throw new Error('Choose --key-env or --key-stdin.')
      credential = args.keyStdin ? { providerId, baseURL: provider.baseURL, configDir: userConfigDirectory(cwd, env) } : undefined
      set(['providers', providerId, 'accounts', accountId], {
        ...(args.keyEnv ? { apiKeyEnv: args.keyEnv } : { secretRef: previewRef }),
        ...(args.quotaGroup && { quotaGroup: checkedId(args.quotaGroup, 'Quota group') }),
      })
    }
    const preview = previewProviderConfigPatch({ ...context, patch, scope })
    if (preview.revision !== base.revision) throw new Error('Provider configuration changed while preparing the edit; try again.')
    let result: typeof preview | ReturnType<typeof applyProviderConfigPatch> = preview
    if (!args.dryRun) {
      let storedRef: string | undefined
      try {
        if (credential) {
          const op = patch[0]
          if (op?.op !== 'set' || patch.length !== 1) throw new Error('Invalid named-account patch.')
          storedRef = saveProviderCredential({ ...credential, secret: await (deps.readKey ?? readProviderKeyFromStdin)() })
          patch[0] = { ...op, value: { ...(op.value as object), secretRef: storedRef } }
        }
        result = applyProviderConfigPatch({ ...context, patch, scope, expectedRevision: preview.revision })
      } catch (error) {
        if (credential && storedRef) try { removeProviderCredential({ ...credential, secretRef: storedRef }) } catch { /* No key material in errors. */ }
        throw error
      }
    }
    const headline = args.dryRun ? 'Preview (nothing written)' : result.changed ? 'Saved' : 'Already up to date'
    const output = { action: args.action, scope, path: result.path, changed: result.changed, verification: result.verification, warnings: result.warnings }
    write(args.json ? JSON.stringify(output) : [ `${headline}: ${result.path}`, ...result.warnings ].map(printable).join('\n'))
    return result.verification === 'unavailable' ? 1 : 0
  } catch (error) {
    const message = error instanceof Error ? printable(error.message).slice(0, 1200) : 'Provider command failed.'
    emit({ action: args.action, error: message }, message)
    return 1
  }
}
