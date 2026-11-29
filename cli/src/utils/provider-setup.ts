import { isDeepStrictEqual } from 'node:util'

import {
  applyProviderConfigPatch,
  buildDiscoveredModelConfigPatch,
  clearDegradedProviderRoutes,
  getProviderConfigEditTargets,
  loadProviderConfigSync,
  previewProviderConfigPatch,
  providerConfigFileSchema,
  resolveConfiguredProviderModelMetadata,
  resolveProviderRoutePlan,
} from '@openbuff/sdk'

import { getProjectRoot } from '../project-files'
import { inspectOpenbuffRouteReadiness } from './openbuff-provider'

import type {
  ProviderConfigEditScope,
  ProviderConfigPatch,
} from '@openbuff/sdk'
import type {
  KnownModelOption,
  ModelRouteTarget,
  ReasoningEffortInput,
} from './openbuff-provider'

type EditTarget = ReturnType<typeof getProviderConfigEditTargets>[number]
type LoadedProviderConfig = ReturnType<typeof loadProviderConfigSync>
export type ProviderEditIntent = {
  title: string
  patch: ProviderConfigPatch
  /** Models explicitly selected by this edit, not unrelated inherited routes. */
  models?: readonly string[]
  discoveredModel?: KnownModelOption
  /** Provider-specific patches may only touch the document that owns the provider. */
  providerOwner?: string
  warnings?: readonly string[]
}
export type ProviderEditReview = {
  target: EditTarget
  intent: ProviderEditIntent
  patch: ProviderConfigPatch
  revision: string
  active: boolean
  changed: boolean
  warnings: readonly string[]
}
export type ProviderEditOutcome = {
  path: string
  status: 'no-op' | 'inactive' | 'shadowed' | 'effective'
}
export type ProviderEditDependencies = {
  targets: () => readonly EditTarget[]
  preview: (
    intent: ProviderEditIntent,
    target: EditTarget,
  ) => ProviderEditReview | Promise<ProviderEditReview>
  apply: (
    review: ProviderEditReview,
  ) => ProviderEditOutcome | Promise<ProviderEditOutcome>
}

let modelRoutingRevision = 0
const modelRoutingListeners = new Set<() => void>()

export function getModelRoutingRevision(): number {
  return modelRoutingRevision
}

export function subscribeToModelRouting(listener: () => void): () => void {
  modelRoutingListeners.add(listener)
  return () => {
    modelRoutingListeners.delete(listener)
  }
}

export function notifyProviderRoutingChanged(): void {
  clearDegradedProviderRoutes()
  modelRoutingRevision++
  for (const listener of modelRoutingListeners) listener()
}

export function readProviderEditArgs(input: string): {
  parts: string[]
  scope?: ProviderConfigEditScope
} {
  const tokens = input.trim().split(/\s+/).filter(Boolean)
  const parts: string[] = []
  let scope: ProviderConfigEditScope | undefined
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (token === '--scope') {
      const value = tokens[++index]
      if (
        scope ||
        (value !== 'global' && value !== 'project' && value !== 'explicit')
      ) {
        throw new Error('Choose one --scope global|project|explicit.')
      }
      scope = value
    } else if (token.startsWith('-') && token !== '-') {
      throw new Error(
        'Unknown option. Use --scope global|project|explicit to select a review destination.',
      )
    } else {
      parts.push(token)
    }
  }
  return { parts, scope }
}

export function routeEditPaths(target: ModelRouteTarget): {
  model: string[]
  effort: string[]
} {
  if (target.type === 'mode')
    return {
      model: ['modes', target.mode],
      effort: ['modeReasoningEfforts', target.mode],
    }
  if (target.type === 'agent')
    return {
      model: ['agents', target.agentId],
      effort: ['agentReasoningEfforts', target.agentId],
    }
  return { model: ['defaultModel'], effort: ['defaultReasoningEffort'] }
}

export function buildRouteEdit(
  target: ModelRouteTarget,
  model?: string,
  effort?: ReasoningEffortInput,
  discoveredModel?: KnownModelOption,
): ProviderEditIntent {
  const paths = routeEditPaths(target)
  const patch: Array<ProviderConfigPatch[number]> = []
  if (model) patch.push({ op: 'set', path: paths.model, value: model })
  if (effort === 'default') patch.push({ op: 'unset', path: paths.effort })
  else if (effort) patch.push({ op: 'set', path: paths.effort, value: effort })
  const label =
    target.type === 'default'
      ? 'default'
      : target.type === 'mode'
        ? `mode ${target.mode}`
        : `agent ${target.agentId}`
  return {
    title: model
      ? `Route ${label} → ${model}${effort ? ` (${effort} reasoning)` : ''}`
      : `Set ${label} reasoning → ${effort}`,
    patch,
    models: model ? [model] : undefined,
    discoveredModel: discoveredModel?.discovered ? discoveredModel : undefined,
  }
}

export function buildAgentInheritanceEdit(agentId: string): ProviderEditIntent {
  const paths = routeEditPaths({ type: 'agent', agentId })
  return {
    title: `Use inherited routing for ${agentId}`,
    patch: [
      { op: 'unset', path: paths.model },
      { op: 'unset', path: paths.effort },
    ],
  }
}

export function buildFailoverEdit(
  models: string[],
  discoveredModel?: KnownModelOption,
): ProviderEditIntent {
  return {
    title: 'Update legacy failover chain',
    patch: [{ op: 'set', path: ['failoverModels'], value: models }],
    models: discoveredModel ? [discoveredModel.model] : undefined,
    discoveredModel: discoveredModel?.discovered ? discoveredModel : undefined,
  }
}

function editContext() {
  return { cwd: getProjectRoot() ?? process.cwd() }
}

/** Model catalogs never cause provider entries to be cloned into another scope. */
function materializePatch(
  intent: ProviderEditIntent,
  target: EditTarget,
  loaded: LoadedProviderConfig,
): ProviderConfigPatch {
  const discovered = intent.discoveredModel
  const providerId = discovered?.providerId ?? intent.providerOwner
  if (
    providerId &&
    loaded.sourceFiles?.providers?.[providerId] !== target.path
  ) {
    throw new Error(
      `Select the document that defines '${providerId}'. Inherited providers and included files are not copied or edited implicitly.`,
    )
  }
  if (!discovered) return intent.patch
  return [
    ...intent.patch,
    ...buildDiscoveredModelConfigPatch({
      providerId: discovered.providerId,
      modelId: discovered.providerModelId,
      rawModelId: true,
      loadedConfig: loaded,
    }),
  ]
}

function patchedConfig(
  config: LoadedProviderConfig['config'],
  patch: ProviderConfigPatch,
) {
  const draft = structuredClone(config) as Record<string, unknown>
  for (const op of patch) {
    let parent = draft
    for (const key of op.path.slice(0, -1)) {
      if (['__proto__', 'prototype', 'constructor'].includes(key))
        throw new Error('Invalid configuration field.')
      const value = Object.hasOwn(parent, key) ? parent[key] : undefined
      parent =
        value && typeof value === 'object' && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : ((parent[key] = {}) as Record<string, unknown>)
    }
    const key = op.path.at(-1)!
    if (['__proto__', 'prototype', 'constructor'].includes(key))
      throw new Error('Invalid configuration field.')
    if (op.op === 'unset') delete parent[key]
    else parent[key] = structuredClone(op.value)
  }
  return providerConfigFileSchema.parse(draft)
}

function readField(value: unknown, path: readonly string[]) {
  for (const key of path) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key))
      return undefined
    value = (value as Record<string, unknown>)[key]
  }
  return value
}

const isEffective = (
  actual: LoadedProviderConfig,
  expected: LoadedProviderConfig['config'],
  patch: ProviderConfigPatch,
) =>
  patch.every((op) =>
    isDeepStrictEqual(
      readField(actual.config, op.path),
      readField(expected, op.path),
    ),
  )

export function describeProviderEditOutcome(
  outcome: ProviderEditOutcome,
): string {
  switch (outcome.status) {
    case 'no-op':
      return `Unchanged: ${outcome.path}. No file write was needed.`
    case 'inactive':
      return `Saved to ${outcome.path}, but inactive in this session (pinned config, trust, or a config error).`
    case 'shadowed':
      return `Saved to ${outcome.path}, but shadowed or inherited values are still effective. Check /provider status or /models.`
    case 'effective':
      return `Saved: ${outcome.path}. Effective configuration verified locally.`
  }
}

export const providerEditDependencies = {
  targets: () => getProviderConfigEditTargets(editContext()),
  preview(intent, target) {
    const context = editContext()
    const current = getProviderConfigEditTargets(context).find(
      (candidate) => candidate.scope === target.scope,
    )
    if (!current || current.path !== target.path)
      throw new Error('Configuration destination changed. Choose it again.')
    const loaded = loadProviderConfigSync(context)
    const patch = materializePatch(intent, target, loaded)
    const active =
      target.scope === 'explicit' ||
      !getProviderConfigEditTargets(context).some(
        ({ scope }) => scope === 'explicit',
      )
    const next = patchedConfig(loaded.config, patch)
    for (const model of intent.models ?? []) {
      // Ignore legacy fallbacks when validating the selected primary. A broken
      // named route cannot be masked by an unrelated effective backup.
      const hypothetical = {
        ...loaded,
        config: { ...next, failoverModels: [] },
      }
      const plan = resolveProviderRoutePlan({
        model,
        loadedConfig: hypothetical,
      })
      if (
        !plan.candidates.length ||
        !plan.candidates.every((candidate) =>
          resolveConfiguredProviderModelMetadata({
            model: candidate.model,
            target: candidate.target,
            loadedConfig: hypothetical,
          }),
        )
      ) {
        throw new Error(
          `Model route '${model}' is not mapped or is denied by configuration.`,
        )
      }
    }
    const preview = previewProviderConfigPatch({
      ...context,
      scope: target.scope,
      patch,
    })
    const warnings = [...(intent.warnings ?? []), ...preview.warnings]
    if (target.scope === 'explicit')
      warnings.push('OPENBUFF_PROVIDER_CONFIG pins this active file.')
    for (const model of intent.models ?? []) {
      const readiness = inspectOpenbuffRouteReadiness(model, preview.loaded)
      warnings.push(
        ...(readiness.candidates.length
          ? readiness.candidates.map(({ label }) => label)
          : ['The selected route will not be effective in this session.']),
      )
    }
    if (!active)
      warnings.push(
        'Inactive destination: OPENBUFF_PROVIDER_CONFIG pins the active file.',
      )
    if (target.scope === 'project')
      warnings.push(
        'Project trust policy may withhold credentials or routes. Do not commit private configuration.',
      )
    if (patch.some(({ op }) => op === 'unset'))
      warnings.push(
        'Unset removes a declaration in this file only; inherited values may remain.',
      )
    return {
      target,
      intent,
      patch,
      revision: preview.revision,
      active,
      changed: preview.changed,
      warnings,
    }
  },
  apply(review) {
    const context = editContext()
    const current = getProviderConfigEditTargets(context).find(
      (candidate) => candidate.scope === review.target.scope,
    )
    if (!current || current.path !== review.target.path)
      throw new Error('Configuration destination changed. Choose it again.')
    const before = loadProviderConfigSync(context)
    const expected = patchedConfig(before.config, review.patch)
    const result = applyProviderConfigPatch({
      ...context,
      scope: review.target.scope,
      patch: review.patch,
      expectedRevision: review.revision,
    })
    if (!result.changed) return { path: result.path, status: 'no-op' }
    const actual = result.loaded
    if (
      !review.active ||
      result.verification !== 'verified' ||
      actual.diagnostics?.length ||
      !actual.sourceFilePaths.includes(result.path)
    ) {
      return { path: result.path, status: 'inactive' }
    }
    if (!isEffective(actual, expected, review.patch)) {
      const gated = actual.projectTrust?.gated.some(
        ({ filePath }) => filePath === result.path,
      )
      return { path: result.path, status: gated ? 'inactive' : 'shadowed' }
    }
    notifyProviderRoutingChanged()
    return { path: result.path, status: 'effective' }
  },
} satisfies ProviderEditDependencies

export function runScopedProviderEdit(
  intent: ProviderEditIntent,
  scope: ProviderConfigEditScope,
): ProviderEditOutcome {
  const target = providerEditDependencies
    .targets()
    .find((candidate) => candidate.scope === scope)
  if (!target) throw new Error(`The ${scope} destination is unavailable.`)
  return providerEditDependencies.apply(
    providerEditDependencies.preview(intent, target),
  )
}
