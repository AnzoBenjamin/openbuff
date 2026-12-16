import { createHash } from 'node:crypto'
import { contextPlannerModes } from '@codebuff/common/types/context-planner'
import fs from 'fs'
import os from 'os'
import path from 'path'

import { z } from 'zod/v4'

import { MAX_TRANSPORT_SAFE_PAYLOAD_BYTES } from '@codebuff/common/actions'
import { CHATGPT_OAUTH_OPENAI_MODEL_ALLOWLIST } from '@codebuff/common/constants/chatgpt-oauth'

import { getConfigDir } from './credentials'
import { getSystemProcessEnv } from './env'
import { resolveModelsDevModelCapabilities } from './model-capability-catalog'
import { isProviderCredentialRef, readProviderCredential } from './provider-credential-store'
import {
  PROJECT_TRUST_ENV_VAR,
  canonicalProjectRoot,
  computeProjectConfigHash,
  describeProjectTrustOverride,
  getProjectTrustOverride,
  getProjectTrustStorePath,
  parseProjectTrustStore,
  readProjectTrustStoreSync,
  resolveStoredProjectTrust,
} from './project-trust'
import { hostExecutionConfigSchema } from './services/host-execution-config'
import { spendingPolicySchema } from './services/request-admission-store'
import type { SpendingPolicy } from '@codebuff/common/types/request-admission'
import {
  terminalTimeoutPolicySchema,
  mergeTerminalTimeoutPolicies,
  tightenTerminalTimeoutPolicy,
} from './services/terminal-timeout-policy'
import type { TerminalTimeoutPolicy } from './services/terminal-timeout-policy'

import type {
  ProjectTrustDecision,
  ProjectTrustGatedItem,
  ProjectTrustState,
  ProjectTrustStore,
} from './project-trust'
import type { FileChangeHook } from './tools/file-change-hooks'

export const PROVIDER_CONFIG_ENV_VAR = 'OPENBUFF_PROVIDER_CONFIG'
export const OPENBUFF_TRUST_ANCESTOR_CONFIG_ENV_VAR =
  'OPENBUFF_TRUST_ANCESTOR_CONFIG'
const PROVIDER_CONFIG_FILE_NAME = 'openbuff.json'
const GLOBAL_PROVIDER_CONFIG_FILE_NAME = 'provider-config.json'

// Maximum number of ancestor directories to scan for provider config files.
// A monorepo workspace root is typically 3-5 levels above a subpackage; this
// ceiling comfortably covers that while guaranteeing the walk never reaches
// the filesystem root. See C1.3 (ancestor config injection).
const MAX_ANCESTOR_SCAN_DEPTH = 10

const configFragmentPathsSchema = z
  .union([z.string().min(1), z.array(z.string().min(1))])
  .optional()

const envVarNameSchema = z
  .string()
  .regex(
    /^[A-Z_][A-Z0-9_]*$/,
    'apiKeyEnv must be an environment variable name like OPENAI_API_KEY',
  )

const modelMapSchema = z.record(z.string().min(1), z.string().min(1))
const positiveIntSchema = z.number().int().positive()
const nonNegativeNumberSchema = z.number().nonnegative()
const providerModeNames = ['default', 'plan', 'executePlan'] as const
type ProviderModeName = (typeof providerModeNames)[number]
export const reasoningEffortSchema = z.enum([
  'high',
  'medium',
  'low',
  'minimal',
  'none',
])
export type OpenbuffReasoningEffort = z.infer<typeof reasoningEffortSchema>
const routableModelValueSchema = z.union([
  z.string().min(1),
  z.object({
    model: z.string().min(1),
    reasoningEffort: reasoningEffortSchema.optional(),
  }),
])
const agentModelValueSchema = routableModelValueSchema
const modeModelSchema = z
  .object({
    default: routableModelValueSchema.optional(),
    plan: routableModelValueSchema.optional(),
    executePlan: routableModelValueSchema.optional(),
  })
  .default({})

export const DEFAULT_PROVIDER_COMPATIBILITY = {
  stripCacheControl: true,
  stringifyTextContent: true,
  supportsTools: true,
  supportsRequiredToolChoice: true,
  supportsStopSequences: false,
  stripProviderMetadata: true,
} as const

// Anthropic Messages API speaks the real protocol: it accepts cache_control
// provider metadata, structured tool content, and provider metadata.
// Defaulting these to the Anthropic-friendly values turns on prompt caching
// and avoids the OpenAI-compatible downgrades. Used by any endpoint flagged
// `anthropic-compatible` (the official API or a compatible gateway).
export const DEFAULT_ANTHROPIC_COMPATIBILITY = {
  stripCacheControl: false,
  stringifyTextContent: false,
  supportsTools: true,
  supportsRequiredToolChoice: true,
  supportsStopSequences: true,
  stripProviderMetadata: false,
} as const

const providerCompatibilitySchema = z
  .object({
    /** Remove prompt-cache provider metadata that strict OpenAI-compatible APIs reject. */
    stripCacheControl: z.boolean().default(true),
    /** Send text-only user content as a plain string instead of [{ type: "text" }]. */
    stringifyTextContent: z.boolean().default(true),
    /** If false, Openbuff omits tool definitions for this provider. */
    supportsTools: z.boolean().default(true),
    /** If false, Openbuff downgrades `tool_choice: "required"` to provider default tool choice. */
    supportsRequiredToolChoice: z.boolean().default(true),
    /** If false, Openbuff enforces stop sequences locally without sending `stop` to the provider. */
    supportsStopSequences: z.boolean().default(false),
    /** If true, Openbuff omits non-provider request metadata for this provider. */
    stripProviderMetadata: z.boolean().default(true),
    /** Explicit override for stream_options.include_usage. Canonical OpenAI/OpenRouter routes default true. */
    includeUsage: z.boolean().optional(),
    /** Replay assistant reasoning on providers that require it. */
    reasoningReplay: z.enum(['required', 'none']).optional(),
  })
  .default(DEFAULT_PROVIDER_COMPATIBILITY)

const openAICompatibleProviderCompatibilitySchema = providerCompatibilitySchema
  .unwrap()
  .extend({
    /** Enable the session cache key on Chat; omit it on Responses only when false. */
    promptCacheKey: z.boolean().optional(),
  })
  .default(DEFAULT_PROVIDER_COMPATIBILITY)

export const providerDiscoverySchema = z.object({
  /** Discovery strategy. Auto-detected from baseURL if not specified. */
  strategy: z
    .enum(['openai-compatible', 'ollama', 'openrouter', 'custom'])
    .default('openai-compatible'),
  /** Custom discovery endpoint URL. Defaults to <baseURL>/models. */
  endpoint: z.string().url().optional(),
  /** Whether discovery sends the provider Authorization header. */
  auth: z.enum(['auto', 'provider', 'none']).default('auto'),
  /** JSON path to the models array in the response. Defaults vary by strategy ("data" for openai-compatible, "models" for ollama). */
  arrayPath: z.string().min(1).optional(),
  /** JSON path to the model id field within each model object. Defaults vary by strategy ("id" for openai-compatible, "name" for ollama). */
  idPath: z.string().min(1).optional(),
})

export type ProviderDiscovery = z.infer<typeof providerDiscoverySchema>
export type ProviderDiscoveryInput = z.input<typeof providerDiscoverySchema>

/**
 * Default transport-safe byte band for a single assistant response / tool-call
 * payload.
 *
 * Deliberately far below any provider's real output budget (a maxed-out token
 * budget is orders of magnitude larger) while comfortably above real tool-call
 * payloads, so it marks a response as truncated without constraining a
 * legitimate one. Models whose transport band differs declare their own
 * `maxOutputBytes`; this is only the fallback.
 *
 * DERIVED, never restated: this is not a copy of the common transport band
 * `MAX_TRANSPORT_SAFE_PAYLOAD_BYTES` (`common/src/actions.ts`) — it republishes
 * that binding under the provider-config name (a live ESM alias), so there is no
 * second value to keep in sync and no edit path that can leave the SDK default
 * behind when the common band changes. See {@link getMaxOutputBytesForModel} for
 * the resolution order.
 */
export { MAX_TRANSPORT_SAFE_PAYLOAD_BYTES as DEFAULT_MAX_OUTPUT_BYTES }

export const modelCapabilitiesSchema = z.object({
  input: z
    .object({
      image: z.boolean().optional(),
      file: z.boolean().optional(),
    })
    .optional(),
  context: z
    .object({
      windowTokens: positiveIntSchema.optional(),
      outputTokens: positiveIntSchema.optional(),
    })
    .optional(),
  /**
   * Transport-safe byte band for a single assistant response / tool-call
   * payload: how many bytes one response may occupy on the wire before a
   * provider or intermediary is expected to cut it. Undefined means "use
   * DEFAULT_MAX_OUTPUT_BYTES", so only a model with a known different ceiling
   * needs to declare it.
   *
   * This is the SAME band as the common `MAX_TRANSPORT_SAFE_PAYLOAD_BYTES`
   * (`DEFAULT_MAX_OUTPUT_BYTES` republishes that binding), optionally tuned per
   * model — not a separate concept. The band is a config-side envelope: its
   * runtime consumer is the sdk stream's band diagnostic, not the marker
   * setter — the stream-only `ToolCallStreamChunk.transportTruncated` marker
   * (`common/src/types/contracts/llm.ts`) is set solely by the provider's
   * `finishReason === 'length'` report.
   */
  maxOutputBytes: z.number().int().positive().optional(),
  reasoning: z
    .object({
      supported: z.boolean().optional(),
      efforts: z.array(reasoningEffortSchema).optional(),
      defaultEffort: reasoningEffortSchema.optional(),
    })
    .optional(),
  tools: z
    .object({
      supported: z.boolean().optional(),
      requiredToolChoice: z.boolean().optional(),
      structuredOutputs: z.boolean().optional(),
    })
    .optional(),
  promptCaching: z
    .object({
      supported: z.boolean().optional(),
      readTokens: z.boolean().optional(),
      writeTokens: z.boolean().optional(),
    })
    .optional(),
  pricing: z
    .object({
      inputPerMillionTokens: nonNegativeNumberSchema.optional(),
      outputPerMillionTokens: nonNegativeNumberSchema.optional(),
      cacheWriteInputPerMillionTokens: nonNegativeNumberSchema.optional(),
      cachedInputPerMillionTokens: nonNegativeNumberSchema.optional(),
      currency: z.string().min(1).optional(),
    })
    .optional(),
  quality: z
    .object({
      tier: z.enum(['economy', 'balanced', 'premium', 'frontier']).optional(),
      score: z.number().min(0).max(100).optional(),
      label: z.string().min(1).optional(),
      /** Empirical coding scores only. Omit dimensions that have not been measured. */
      coding: z
        .array(
          z.object({
            score: z.number().min(0).max(100),
            language: z.string().min(1).optional(),
            taskType: z.string().min(1).optional(),
            agentRole: z.string().min(1).optional(),
            sampleSize: positiveIntSchema.optional(),
            measuredAt: z.string().min(1).optional(),
            benchmark: z.string().min(1).optional(),
          }),
        )
        .optional(),
    })
    .optional(),
})

const modelCapabilitiesByModelSchema = z.record(
  z.string().min(1),
  modelCapabilitiesSchema,
)

/**
 * Hosts that may be reached over plain http. WHATWG `URL.hostname` keeps the
 * brackets on IPv6 literals, so IPv6 loopback is `[::1]`, never `::1`.
 * `host.docker.internal` is Docker's name for the host machine, used to reach
 * a local Ollama/vLLM server from inside a container.
 */
export const LOCAL_HTTP_HOSTNAMES: ReadonlySet<string> = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
  'host.docker.internal',
])

export function isLocalHttpUrl(value: string): boolean {
  const url = new URL(value)
  return (
    url.protocol === 'http:' &&
    LOCAL_HTTP_HOSTNAMES.has(url.hostname.toLowerCase())
  )
}

const openAIApiSchema = z.enum(['chat-completions', 'responses'])
export type OpenAIApi = z.infer<typeof openAIApiSchema>

const providerRoutingIdSchema = z.string().min(1).max(1024).regex(/^[^\s\x00-\x1f\x7f]+$/)
const providerAccountSchema = z.strictObject({
  apiKeyEnv: envVarNameSchema.optional(),
  secretRef: z.string().refine(isProviderCredentialRef, 'Invalid provider credential reference').optional(),
  quotaGroup: providerRoutingIdSchema.optional(),
}).refine(
  ({ apiKeyEnv, secretRef }) => (apiKeyEnv === undefined) !== (secretRef === undefined),
  'An account must specify exactly one of apiKeyEnv or secretRef',
)
const providerAccountsSchema = z.record(providerRoutingIdSchema, providerAccountSchema)
const providerRouteTargetSchema = z.strictObject({
  provider: providerRoutingIdSchema,
  model: providerRoutingIdSchema.refine((model) => !model.startsWith('route:'), 'A route candidate must name a concrete model'),
  api: openAIApiSchema.optional(),
  account: providerRoutingIdSchema.optional(),
})
const namedProviderRoutesSchema = z.record(
  providerRoutingIdSchema,
  z.strictObject({ candidates: z.array(providerRouteTargetSchema).min(1).max(16) }),
)

export type ProviderRouteTarget = z.infer<typeof providerRouteTargetSchema>
export type ProviderRouteCandidate = {
  id: string
  model: string
  logicalModel: string
  target?: ProviderRouteTarget
  quotaKey?: string
}

function providerCanSendCredentials(provider: { apiKeyEnv?: string; accounts?: object; baseURL: string }): boolean {
  return (!provider.apiKeyEnv && !Object.keys(provider.accounts ?? {}).length) ||
    new URL(provider.baseURL).protocol === 'https:'
}

const openAICompatibleProviderSchema = z
  .object({
    type: z.literal('openai-compatible').default('openai-compatible'),
    baseURL: z
      .string()
      .url()
      .refine((value) => {
        const protocol = new URL(value).protocol
        return protocol === 'https:' || protocol === 'http:'
      }, 'baseURL must use http or https'),
    apiKeyEnv: envVarNameSchema.optional(),
    accounts: providerAccountsSchema.optional(),
    models: z.union([z.array(z.string().min(1)), modelMapSchema]),
    supportsStructuredOutputs: z.boolean().default(false),
    /** Advertised protocols. Omission preserves legacy routing. */
    apis: z.array(openAIApiSchema).min(1).optional(),
    /** When omitted, prefer Chat Completions if advertised, or the first API. */
    defaultApi: openAIApiSchema.optional(),
    compatibility: openAICompatibleProviderCompatibilitySchema,
    /** @deprecated Unused for capability resolution. Use defaultCapabilities.context.windowTokens instead. */
    contextWindowTokens: positiveIntSchema.optional(),
    /** @deprecated Unused for capability resolution. Use modelCapabilities.<model>.context.windowTokens instead. */
    modelContextWindowTokens: z
      .record(z.string().min(1), positiveIntSchema)
      .optional(),
    /** Provider-level default capability metadata. */
    defaultCapabilities: modelCapabilitiesSchema.optional(),
    /** Per-model capability metadata keyed by requested or provider model id. */
    modelCapabilities: modelCapabilitiesByModelSchema.optional(),
    /** Discovery settings for auto-fetching available models from the provider endpoint. */
    discovery: providerDiscoverySchema.optional(),
  })
  .refine(providerCanSendCredentials, 'Providers with apiKeyEnv or accounts must use https baseURL')
  .refine((provider) => !provider.accounts || isAccountBaseUrl(provider.baseURL),
    'Providers with accounts must use a baseURL without userinfo, query or fragment')
  .refine(
    (provider) =>
      new URL(provider.baseURL).protocol !== 'http:' ||
      isLocalHttpUrl(provider.baseURL),
    'http baseURL is only allowed for local providers',
  )
  .refine(
    (provider) =>
      provider.defaultApi === undefined ||
      provider.apis?.includes(provider.defaultApi) === true,
    { path: ['defaultApi'], message: 'defaultApi must be declared in apis' },
  )

function isAccountBaseUrl(baseURL: string): boolean {
  try {
    const url = new URL(baseURL)
    return !url.username && !url.password && !/[?#]/.test(baseURL)
  } catch {
    return false
  }
}

const chatGptOAuthProviderSchema = z.object({
  type: z.literal('chatgpt-oauth'),
  accounts: z.never().optional(),
  models: z.union([z.array(z.string().min(1)), modelMapSchema]),
  compatibility: providerCompatibilitySchema,
  /** @deprecated Unused for capability resolution. Use defaultCapabilities.context.windowTokens instead. */
  contextWindowTokens: positiveIntSchema.optional(),
  /** @deprecated Unused for capability resolution. Use modelCapabilities.<model>.context.windowTokens instead. */
  modelContextWindowTokens: z
    .record(z.string().min(1), positiveIntSchema)
    .optional(),
  /** Provider-level default capability metadata. */
  defaultCapabilities: modelCapabilitiesSchema.optional(),
  /** Per-model capability metadata keyed by requested or provider model id. */
  modelCapabilities: modelCapabilitiesByModelSchema.optional(),
  /** Discovery settings for auto-fetching available models (defaults to none). */
  discovery: providerDiscoverySchema.optional(),
})

const anthropicCompatibilitySchema = z
  .object({
    stripCacheControl: z.boolean().default(false),
    stringifyTextContent: z.boolean().default(false),
    supportsTools: z.boolean().default(true),
    supportsRequiredToolChoice: z.boolean().default(true),
    supportsStopSequences: z.boolean().default(true),
    stripProviderMetadata: z.boolean().default(false),
    reasoningReplay: z.enum(['required', 'none']).optional(),
  })
  .default(DEFAULT_ANTHROPIC_COMPATIBILITY)

const anthropicProviderSchema = z
  .object({
    type: z.literal('anthropic-compatible'),
    /**
     * API root. A bare host (e.g. https://cc.freemodel.dev) is treated as the
     * root and requests go to <baseURL>/v1/messages (Claude Code convention).
     * Defaults to the official Anthropic API.
     */
    baseURL: z
      .string()
      .url()
      .refine((value) => {
        const protocol = new URL(value).protocol
        return protocol === 'https:' || protocol === 'http:'
      }, 'baseURL must use http or https')
      .default('https://api.anthropic.com'),
    apiKeyEnv: envVarNameSchema.optional(),
    accounts: providerAccountsSchema.optional(),
    models: z.union([z.array(z.string().min(1)), modelMapSchema]),
    compatibility: anthropicCompatibilitySchema,
    /** @deprecated Unused for capability resolution. Use defaultCapabilities.context.windowTokens instead. */
    contextWindowTokens: positiveIntSchema.optional(),
    /** @deprecated Unused for capability resolution. Use modelCapabilities.<model>.context.windowTokens instead. */
    modelContextWindowTokens: z
      .record(z.string().min(1), positiveIntSchema)
      .optional(),
    /** Provider-level default capability metadata. */
    defaultCapabilities: modelCapabilitiesSchema.optional(),
    /** Per-model capability metadata keyed by requested or provider model id. */
    modelCapabilities: modelCapabilitiesByModelSchema.optional(),
  })
  .refine(providerCanSendCredentials, 'Providers with apiKeyEnv or accounts must use https baseURL')
  .refine((provider) => !provider.accounts || isAccountBaseUrl(provider.baseURL),
    'Providers with accounts must use a baseURL without userinfo, query or fragment')
  .refine(
    (provider) =>
      new URL(provider.baseURL).protocol !== 'http:' ||
      isLocalHttpUrl(provider.baseURL),
    'http baseURL is only allowed for local providers',
  )

const providerSchema = z.union([
  openAICompatibleProviderSchema,
  chatGptOAuthProviderSchema,
  anthropicProviderSchema,
])
const DEFAULT_INDEXING_CONFIG = {
  enabled: true,
  cacheDir: '.codebuff-index',
  exclude: [] as string[],
  semantic: {
    enabled: false,
    model: undefined as string | undefined,
  },
}

const indexingConfigSchema = z
  .object({
    /** Build a lightweight local repository index for faster file discovery. */
    enabled: z.boolean().default(true),
    /** Cache directory relative to the project root. */
    cacheDir: z
      .string()
      .regex(
        /^\.[A-Za-z0-9._-]+$/,
        'indexing.cacheDir must be a single hidden directory name',
      )
      .refine((value) => value !== '.git', 'indexing.cacheDir cannot be .git')
      .default('.codebuff-index'),
    /** Additional path patterns or directory names to exclude from indexing. */
    exclude: z.array(z.string().min(1)).default([]),
    /** Maximum files to index before reporting partial coverage. */
    maxFiles: z.number().int().min(100).max(100_000).optional(),
    /** Optional BYOK semantic indexing. Sends bounded file samples to the configured embedding model. */
    semantic: z
      .object({
        enabled: z.boolean().default(false),
        model: z.string().min(1).optional(),
      })
      .refine((value) => !value.enabled || Boolean(value.model), {
        message:
          'indexing.semantic.model is required when semantic indexing is enabled',
        path: ['model'],
      })
      .default(DEFAULT_INDEXING_CONFIG.semantic),
    /**
     * Optional indexing ranking weights used to tune lexical, graph, and
     * semantic-blend scoring. Every field is optional; when `weights` is
     * omitted entirely the indexer falls back to its historical hardcoded
     * defaults (lexical, graph, and `semanticBlend`), so this stays fully
     * backwards compatible. The field names mirror `IndexingWeights` in the
     * indexer package but the schema is defined inline to keep the SDK
     * self-contained. Values are finite numbers (no positivity constraint —
     * `0` is valid to disable an edge type, and fractional defaults like 2.5
     * and 0.6 are supported).
     */
    weights: z
      .object({
        lexical: z
          .object({
            fileName: nonNegativeNumberSchema.optional(),
            path: nonNegativeNumberSchema.optional(),
            symbol: nonNegativeNumberSchema.optional(),
            heading: nonNegativeNumberSchema.optional(),
            concept: nonNegativeNumberSchema.optional(),
            import: nonNegativeNumberSchema.optional(),
            /** Match against code chunk qualifiedName/kind (LexicalWeights.chunk). */
            chunk: nonNegativeNumberSchema.optional(),
          })
          .optional(),
        graph: z
          .object({
            defines: nonNegativeNumberSchema.optional(),
            imports: nonNegativeNumberSchema.optional(),
            references: nonNegativeNumberSchema.optional(),
            containsHeading: nonNegativeNumberSchema.optional(),
            mentions: nonNegativeNumberSchema.optional(),
            calls: nonNegativeNumberSchema.optional(),
          })
          .optional(),
        semanticBlend: nonNegativeNumberSchema.optional(),
      })
      .optional(),
    /** Optional backend selector ('auto' default). Switching away from 'auto' requires authorizedBackendMigration: true. */
    backend: z.enum(['auto', 'embedded', 'rust-sqlite']).optional(),
    /** Explicit authorization required when switching indexing.backend away from 'auto'. */
    authorizedBackendMigration: z.boolean().optional(),
    /** Optional file-watcher budget caps. */
    watchBudget: z
      .object({
        maxWatches: z.number().int().min(64).max(1_000_000).optional(),
        coalesceWindowMs: z.number().int().min(5).max(10_000).optional(),
      })
      .optional(),
    /** Optional offline-validated linear reranker policy. */
    reranker: z
      .object({
        enabled: z.boolean().default(false),
        weightsPath: z.string().min(1).optional(),
      })
      .optional(),
  })
  .refine(
    (value) =>
      value.backend === undefined ||
      value.backend === 'auto' ||
      value.authorizedBackendMigration === true,
    {
      message:
        'indexing.authorizedBackendMigration must be true when switching indexing.backend away from "auto"',
      path: ['authorizedBackendMigration'],
    },
  )
  .default(DEFAULT_INDEXING_CONFIG)

export const intelligenceConfigSchema = z
  .object({
    backend: z.enum(['auto', 'embedded', 'rust-sqlite']).default('auto'),
    authorizedMigration: z.boolean().default(false),
    watchBudget: z
      .object({
        maxWatches: z.number().int().min(64).max(1_000_000).default(8192),
        coalesceWindowMs: z.number().int().min(5).max(10_000).default(50),
      })
      .default({ maxWatches: 8192, coalesceWindowMs: 50 }),
    reranker: z
      .object({
        enabled: z.boolean().default(false),
        weightsPath: z.string().min(1).optional(),
      })
      .default({ enabled: false }),
    memory: z
      .object({
        enabled: z.boolean().default(true),
        retention: z
          .object({
            archiveDays: z.number().int().min(1).max(3650).default(30),
            maxSnapshots: z.number().int().min(1).max(100_000).default(500),
            maxLogicalBytes: z
              .number()
              .int()
              .min(65_536)
              .max(1_073_741_824)
              .default(33_554_432),
          })
          .default({
            archiveDays: 30,
            maxSnapshots: 500,
            maxLogicalBytes: 33_554_432,
          }),
        strategyAdaptation: z
          .object({
            enabled: z.boolean().default(false),
            maxRankDelta: z.number().min(0).max(0.1).default(0.1),
          })
          .default({ enabled: false, maxRankDelta: 0.1 }),
      })
      .default({
        enabled: true,
        retention: {
          archiveDays: 30,
          maxSnapshots: 500,
          maxLogicalBytes: 33_554_432,
        },
        strategyAdaptation: { enabled: false, maxRankDelta: 0.1 },
      }),
    diagnostics: z
      .object({
        telemetryOptIn: z.boolean().default(false),
      })
      .default({ telemetryOptIn: false }),
  })
  .refine(
    (value) => value.backend === 'auto' || value.authorizedMigration === true,
    {
      message:
        'intelligence.authorizedMigration must be true when switching intelligence.backend away from "auto"',
      path: ['authorizedMigration'],
    },
  )

export type IntelligenceConfig = z.infer<typeof intelligenceConfigSchema>

type MemorySettingsInput = z.input<typeof intelligenceConfigSchema>['memory']
const defaultMemorySettings = intelligenceConfigSchema.parse({}).memory

/** Only explicit leaves override an earlier declaration. Project limits are ceilings. */
function mergeMemorySettings(
  base: IntelligenceConfig['memory'] = defaultMemorySettings,
  input: MemorySettingsInput = {},
  trusted = false,
): IntelligenceConfig['memory'] {
  const allow = (current: boolean, next?: boolean) =>
    next === undefined ? current : next && (trusted || current)
  const limit = (current: number, next?: number) =>
    next === undefined ? current : trusted ? next : Math.min(current, next)
  return {
    enabled: allow(base.enabled, input.enabled),
    retention: {
      archiveDays: limit(base.retention.archiveDays, input.retention?.archiveDays),
      maxSnapshots: limit(base.retention.maxSnapshots, input.retention?.maxSnapshots),
      maxLogicalBytes: limit(base.retention.maxLogicalBytes, input.retention?.maxLogicalBytes),
    },
    strategyAdaptation: {
      enabled: allow(base.strategyAdaptation.enabled, input.strategyAdaptation?.enabled),
      maxRankDelta: limit(base.strategyAdaptation.maxRankDelta, input.strategyAdaptation?.maxRankDelta),
    },
  }
}

function routableModelValueToModel(
  value: z.infer<typeof routableModelValueSchema> | undefined,
): string | undefined {
  return typeof value === 'string' ? value : value?.model
}

function routableModelValueToReasoningEffort(
  value: z.infer<typeof routableModelValueSchema> | undefined,
): OpenbuffReasoningEffort | undefined {
  return typeof value === 'string' ? undefined : value?.reasoningEffort
}

export const fileChangeHookSharedOutputsSchema = z.array(
  z.string().min(1).max(1024).refine(value => {
    const portable = value.replaceAll('\\', '/')
    return value === value.trim() && !portable.startsWith('/') &&
      !portable.split('/').includes('..') &&
      !/[?*{}\[\]:<>|"]/.test(value) &&
      !Array.from(value).some(character => character.charCodeAt(0) < 32)
  }, 'Expected a literal workspace-relative output path (no traversal or glob).'),
).max(32).readonly()

export const fileChangeHookRootSchema = z.string().min(1).max(1024).refine(value =>
  value === value.trim() && !/[\\:\x00-\x1f\x7f]/.test(value) &&
  value.split('/').every(part => part && part !== '.' && part !== '..'),
  'Expected a normalized repository-relative validation root.',
)

export const providerConfigFileSchema = z
  .object({
    /** Base config fragment(s) loaded before this file. Relative paths resolve from the declaring file. */
    extends: configFragmentPathsSchema,
    /** Additional config fragment(s) loaded before this file. Relative paths resolve from the declaring file. */
    include: configFragmentPathsSchema,
    /** Alias for `include`, useful when a config is split into several peer files. */
    includes: configFragmentPathsSchema,
    providers: z.record(z.string().min(1), providerSchema).optional(),
    provider: z.record(z.string().min(1), providerSchema).optional(),
    /** Named, explicitly ordered routes selectable as route:<id>. */
    routes: namedProviderRoutesSchema.optional(),
    /** Model used for any agent without an explicit entry in `agents`. */
    defaultModel: routableModelValueSchema.optional(),
    /** Optional reasoning effort for the default fallback model. */
    defaultReasoningEffort: reasoningEffortSchema.optional(),
    /** Base2 root context projection; eligible runs use active unless overridden. */
    contextPlanner: z.enum(contextPlannerModes).optional(),
    /** Model used when the request contains image inputs and the selected model is not known to support them. */
    visionModel: routableModelValueSchema.optional(),
    /** Optional reasoning effort for the vision fallback model. */
    visionReasoningEffort: reasoningEffortSchema.optional(),
    /**
     * Ordered list of model IDs to attempt as backup providers when the primary
     * model fails with an auth error (401/403) or a persistent 5xx after the
     * inner retry loop exhausts its retries. Model IDs (not provider IDs) — the
     * routing layer maps each to its configured provider. Failover only fires
     * when NO content has been yielded yet, so partial output is never
     * duplicated. 429/408 are retry-only (not failover-eligible) to avoid
     * cascading load across providers.
     */
    failoverModels: z.array(z.string().min(1)).optional(),
    /** Mode-level aliases for the built-in root agents. */
    modes: modeModelSchema,
    /** Optional reasoning efforts for built-in root modes. */
    modeReasoningEfforts: z
      .object({
        default: reasoningEffortSchema.optional(),
        plan: reasoningEffortSchema.optional(),
        executePlan: reasoningEffortSchema.optional(),
      })
      .default({}),
    /** Per-agent requested model overrides. Keys are agent IDs; values are provider-resolvable model IDs. */
    agents: z.record(z.string().min(1), agentModelValueSchema).optional(),
    /** Optional per-agent reasoning efforts. Keys are agent IDs. */
    agentReasoningEfforts: z
      .record(z.string().min(1), reasoningEffortSchema)
      .optional(),
    /** When enabled, choose a phase-appropriate reasoning effort only when no explicit mode/agent/default effort is configured. Model routing is never changed. */
    adaptiveReasoning: z.boolean().optional(),
    /** Local codebase indexing configuration. Enabled by default for metadata-only indexing. */
    indexing: indexingConfigSchema,
    /** Shared repository intelligence settings (backend selection, watch budgets, reranker, memory retention, strategy adaptation, diagnostics). */
    intelligence: intelligenceConfigSchema.optional(),
    /**
     * Commands run by the run_file_change_hooks tool after the agent edits files
     * (e.g. typecheck/lint/test) — the verification gate. Each hook runs when its
     * optional filePattern (glob) matches a changed file, or always if omitted.
     */
    fileChangeHooks: z
      .array(
        z.object({
          name: z.string().min(1).optional(),
          command: z.string().min(1),
          filePattern: z.string().min(1).optional(),
          /** Optional local wall-clock bound. Omitted or -1 adds no local cap; finite parent deadlines still apply. */
          timeoutSeconds: z
            .union([z.literal(-1), z.number().int().positive().max(3600)])
            .optional(),
          /** Run the command once per matching changed file instead of project-wide (FileChangeHook.runPerFile). */
          runPerFile: z.boolean().optional(),
          root: fileChangeHookRootSchema.optional(),
          contractGroup: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/).optional(),
          sharedOutputs: fileChangeHookSharedOutputsSchema.optional().describe(
            'Literal workspace-relative files or directories. Intersecting declarations serialize hooks in the same SDK process.',
          ),
        }),
      )
      .default([]),
    /** Explicit trust boundary for manifest-inferred commands. These may execute repository-controlled build scripts/plugins. Default is disabled; set true only for trusted projects. */
    autoFileChangeHooks: z.boolean().optional(),
    /** Captured host defaults/caps for built-in terminal commands. Untrusted projects may only tighten them. */
    terminalTimeoutPolicy: terminalTimeoutPolicySchema.optional(),
    /** Approval UX for classified terminal effects. */
    approvalMode: z
      .enum(['balanced', 'strict', 'allow-all'])
      .optional()
      .describe(
        'Command approvals: balanced permits routine development and asks for high-impact or unclassified effects; strict asks for every classified effect; allow-all disables command approval prompts. Independent of the filesystem sandbox.',
      ),
    /**
     * Additional roots OUTSIDE the project that read-only tools may reach
     * (read_files, read_logs, read_image, list_directory).
     *
     * Reads only: this never grants write access, and there is no
     * external-write equivalent. Each entry must be an ABSOLUTE path or it is
     * ignored (a relative entry in a possibly-global config file is ambiguous,
     * so it is dropped rather than anchored to a guessed directory).
     * Filesystem roots (`/`, `C:\`) and entries containing a `..` segment are
     * refused, because allowlisting a filesystem root is the opposite of an
     * allowlist. Mandatory-sensitive files (`.env`, `credentials.json`, private
     * keys, ...) stay blocked inside an allowlisted root. The value is applied
     * once per process, so changing it requires restarting openbuff.
     */
    readableRoots: z.array(z.string().min(1)).default([]),
    /**
     * Optional opt-in sandbox policy. An absent block (the default) means
     * fully unrestricted filesystem and terminal access; see the schema
     * `.describe` for the full contract.
     */
    execution: hostExecutionConfigSchema.optional(),
    sandbox: z
      .object({
        mode: z.enum(['unrestricted', 'project']).optional(),
        allowPaths: z.array(z.string().min(1)).default([]),
      })
      .describe(
        'Opt-in sandbox policy. When ABSENT (the default) the run has unrestricted filesystem and terminal access. mode: "project" enables tool-level containment to the project root, OS temp roots, and allowPaths, with sensitive-file filtering. This is an application policy, not OS process isolation. allowPaths entries must be absolute paths or they are dropped at the trust gate.',
      )
      .optional(),
    /** Root-shared provider-request admission. Omitted is uncapped; every finite mode is durable and fail-closed. */
    spending: spendingPolicySchema.optional(),
    /**
     * Optional fixed agent-step cap. Unset or -1 means unlimited productive
     * steps; the configured cap and budget enforcement are what bound runaway
     * runs.
     */
    maxAgentSteps: z
      .union([z.literal(-1), z.number().int().positive().max(100000)])
      .optional(),
    /**
     * Optional cap on the missing-output retry loop for structured-output
     * agents. Unset means unlimited retries (bounded only by the configured
     * step cap); a positive integer caps the retries before the parent
     * receives a null structured value.
     */
    maxMissingOutputRetries: z.number().int().positive().max(100000).optional(),
  })
  .transform((config) => {
    const agents: Record<string, string> = {}
    const explicitAgentReasoningEffortIds = new Set(
      Object.keys(config.agentReasoningEfforts ?? {}),
    )
    const agentReasoningEfforts: Record<string, OpenbuffReasoningEffort> = {
      ...(config.agentReasoningEfforts ?? {}),
    }
    for (const [agentId, value] of Object.entries(config.agents ?? {})) {
      agents[agentId] = routableModelValueToModel(value)!
      const effort = routableModelValueToReasoningEffort(value)
      if (effort) {
        agentReasoningEfforts[agentId] = effort
        explicitAgentReasoningEffortIds.add(agentId)
      }
    }
    const hasExplicitAgentRoute = (agentId: string) =>
      normalizeAgentIdCandidates(agentId).some(
        (candidate) => candidate in agents,
      )
    const hasExplicitAgentReasoningEffort = (agentId: string) =>
      normalizeAgentIdCandidates(agentId).some((candidate) =>
        explicitAgentReasoningEffortIds.has(candidate),
      )

    const modes: Partial<Record<ProviderModeName, string>> = {}
    for (const [mode, value] of Object.entries(config.modes ?? {})) {
      const configuredModel = routableModelValueToModel(value)
      if (configuredModel) {
        modes[mode as ProviderModeName] = configuredModel
      }
    }
    const modeReasoningEfforts: Record<string, OpenbuffReasoningEffort> = {
      ...(config.modeReasoningEfforts ?? {}),
    }
    for (const [mode, value] of Object.entries(config.modes ?? {})) {
      const effort = routableModelValueToReasoningEffort(value)
      if (effort) modeReasoningEfforts[mode] = effort
    }

    const defaultModel = routableModelValueToModel(config.defaultModel)
    const defaultReasoningEffort =
      routableModelValueToReasoningEffort(config.defaultModel) ??
      config.defaultReasoningEffort
    const visionModel = routableModelValueToModel(config.visionModel)
    const visionReasoningEffort =
      routableModelValueToReasoningEffort(config.visionModel) ??
      config.visionReasoningEffort

    return {
      providers: {
        ...(config.provider ?? {}),
        ...(config.providers ?? {}),
      },
      ...(config.routes !== undefined && { routes: config.routes }),
      defaultModel,
      defaultReasoningEffort,
      ...(visionModel !== undefined && { visionModel }),
      ...(visionReasoningEffort !== undefined && { visionReasoningEffort }),
      ...(config.failoverModels !== undefined && {
        failoverModels: config.failoverModels,
      }),
      modes,
      modeReasoningEfforts,
      agents,
      agentReasoningEfforts,
      ...(config.adaptiveReasoning !== undefined && {
        adaptiveReasoning: config.adaptiveReasoning,
      }),
      indexing: config.indexing,
      ...(config.intelligence !== undefined && {
        intelligence: config.intelligence,
      }),
      ...(config.contextPlanner !== undefined && { contextPlanner: config.contextPlanner }),
      fileChangeHooks: config.fileChangeHooks,
      ...(config.autoFileChangeHooks !== undefined && {
        autoFileChangeHooks: config.autoFileChangeHooks,
      }),
      ...(config.terminalTimeoutPolicy !== undefined && {
        terminalTimeoutPolicy: config.terminalTimeoutPolicy,
      }),
      ...(config.approvalMode !== undefined && {
        approvalMode: config.approvalMode,
      }),
      // OPTIONAL in the parsed output on purpose: `sandbox` stays ABSENT
      // unless the fragment explicitly declares it, so the per-fragment
      // merge can distinguish an override that omits the block (inherits
      // the base block wholesale) from one that sets it (override wins).
      ...(config.sandbox !== undefined && { sandbox: config.sandbox }),
      ...(config.execution !== undefined && { execution: config.execution }),
      ...(config.spending !== undefined && { spending: config.spending }),
      // Always present thanks to `.default([])`, so downstream code (the
      // run-start registry wiring) never has to handle `undefined`.
      readableRoots: config.readableRoots,
      // Optional in the resolved config: omitted unless explicitly set, so
      // callers use the unlimited default, bounded only by budget enforcement.
      ...(config.maxAgentSteps !== undefined && {
        maxAgentSteps: config.maxAgentSteps,
      }),
      // Same optional-spread contract as maxAgentSteps: the field stays
      // absent when unset so consumers see unlimited retries, never an
      // implicit cap.
      ...(config.maxMissingOutputRetries !== undefined && {
        maxMissingOutputRetries: config.maxMissingOutputRetries,
      }),
    }
  })

export type ProviderConfigFile = z.infer<typeof providerConfigFileSchema>
export type ProviderConfigFileInput = z.input<typeof providerConfigFileSchema>
export type ProviderCompatibility =
  ProviderConfigFile['providers'][string]['compatibility']
export type ProviderConfig = ProviderConfigFile['providers'][string]
export type ModelCapabilities = z.infer<typeof modelCapabilitiesSchema>
export type ModelCapabilitiesInput = z.input<typeof modelCapabilitiesSchema>
export type OpenAICompatibleProviderConfig = Extract<
  ProviderConfig,
  { type: 'openai-compatible' }
>
export type ChatGptOAuthProviderConfig = Extract<
  ProviderConfig,
  { type: 'chatgpt-oauth' }
>
export type AnthropicProviderConfig = Extract<
  ProviderConfig,
  { type: 'anthropic-compatible' }
>

export type ResolvedProviderModel = {
  providerId: string
  provider: ProviderConfig
  requestedModel: string
  providerModel: string
  /** Selected advertised protocol; absent on legacy routes. */
  openAIApi?: OpenAIApi
  apiKey: string | undefined
  compatibility: ProviderCompatibility
  /** Named account selected by a structured route; never a credential value. */
  account?: string
  /** Environment key name for the selected credential, when applicable. */
  credentialEnv?: string
}

export type ResolvedProviderModelMetadata = Omit<
  ResolvedProviderModel,
  'apiKey'
>

export type LoadedProviderConfig = {
  config: ProviderConfigFile
  /** Host-only captured primary selection. JSON config parsing never sets this field. */
  runModel?: string
  /** Effective project-only providers without authority to join a named route. */
  untrustedRouteProviders?: string[]
  sourceFilePaths: string[]
  /**
   * ER-1 provenance metadata for the `readableRoots` trust gate:
   * `path.resolve(<readableRoots entry>)` -> the absolute path of the config
   * FILE that declared it.
   *
   * Deliberately kept OUTSIDE the parsed `config` object (and OPTIONAL) so the
   * zod schema OUTPUT type is unchanged — adding a required field there caused
   * wide test-fixture churn we already had to repair once. Consumers must fail
   * CLOSED when an effective root has no recorded source here.
   */
  readableRootsSources?: Record<string, string>
  /**
   * Trust-gate provenance for `sandbox.allowPaths`, mirroring
   * `readableRootsSources` above: `path.resolve(<sandbox.allowPaths entry>)`
   * -> the absolute path of the config FILE that declared it. Only ABSOLUTE
   * entries are recorded.
   *
   * Deliberately kept OUTSIDE the parsed `config` object (and OPTIONAL) for
   * the same fixture-stability reason as `readableRootsSources`; consumers
   * must fail CLOSED when an allow path has no recorded source here.
   */
  sandboxAllowPathsSources?: Record<string, string>
  diagnostics?: Array<{
    filePath: string
    message: string
  }>
  /** Ordered individual declarations; includes do not inherit a parent's timeout-policy authority. */
  terminalTimeoutDeclarations?: Array<
    Readonly<{
      filePath: string
      policy: TerminalTimeoutPolicy
      via?: readonly string[]
    }>
  >
  sourceFiles?: {
    providers?: Record<string, string>
    routes?: {
      defaultModel?: string
      visionModel?: string
      modes?: Record<string, string>
      agents?: Record<string, string>
      named?: Record<string, string>
    }
    indexing?: string
    execution?: string
  }
  /**
   * N02 project trust gate. Present whenever the loader classified fragments
   * as project scope (anything outside the user config dir and not the
   * explicit OPENBUFF_PROVIDER_CONFIG selection). `gated` lists what the
   * project config would enable; it is withheld unless status is 'trusted'.
   * Kept out of `diagnostics` on purpose: withheld items are not config
   * errors and must not block runs.
   */
  projectTrust?: ProjectTrustState
}

type ProviderRoutingDeclaration = {
  /** Validated input before schema defaults, so omission inherits across includes. */
  memory?: MemorySettingsInput
  filePath: string
  via: readonly string[]
  config: ProviderConfigFile
  sourceFiles: NonNullable<LoadedProviderConfig['sourceFiles']>
}

type ProviderConfigLoadResult = LoadedProviderConfig & {
  routingDeclarations?: ProviderRoutingDeclaration[]
}

/** Credential references only; never consult the environment or vault. */
export function providerCredentialEnvironmentNames(
  provider: {
    readonly type: ProviderConfig['type']
    readonly apiKeyEnv?: string
    readonly accounts?: Readonly<Record<string, { readonly apiKeyEnv?: string }>>
  },
): string[] {
  if (provider.type === 'chatgpt-oauth') return []
  return [
    ...(provider.apiKeyEnv ? [provider.apiKeyEnv] : []),
    ...Object.values(provider.accounts ?? {}).flatMap((account) =>
      account.apiKeyEnv ? [account.apiKeyEnv] : [],
    ),
  ]
}

/** Explicit sync read port for a per-run configuration capture. */
export interface ConfigReadFs {
  readFile(filePath: string): Uint8Array
  stat(filePath: string): Readonly<{
    kind: 'file' | 'directory' | 'other'
    size: number
    revision: string
  }>
  readDirectory(directory: string): readonly string[]
  realpath(filePath: string): string
}

function optionalConfigStat(reader: ConfigReadFs, filePath: string) {
  try {
    return reader.stat(filePath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
}

const emptyProviderConfig = (): ProviderConfigFile => ({
  providers: {},
  defaultModel: undefined,
  defaultReasoningEffort: undefined,
  visionModel: undefined,
  visionReasoningEffort: undefined,
  modes: {},
  modeReasoningEfforts: {},
  agents: {},
  agentReasoningEfforts: {},
  indexing: {
    enabled: true,
    cacheDir: '.codebuff-index',
    exclude: [],
    semantic: {
      enabled: false,
      model: undefined,
    },
  },
  fileChangeHooks: [],
  autoFileChangeHooks: undefined,
  approvalMode: 'balanced',
  readableRoots: [],
  failoverModels: undefined,
  spending: undefined,
  maxAgentSteps: undefined,
})

function normalizeConfigFragmentPaths(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

function resolveConfigFragmentPath(
  configPath: string,
  fragmentPath: string,
): string {
  return path.isAbsolute(fragmentPath)
    ? fragmentPath
    : path.resolve(path.dirname(configPath), fragmentPath)
}

function expandFragmentPaths(
  resolvedConfigPath: string,
  fragmentPaths: string[],
  reader?: ConfigReadFs,
): string[] {
  const expanded: string[] = []
  for (const fragmentPath of fragmentPaths) {
    const resolvedPath = resolveConfigFragmentPath(
      resolvedConfigPath,
      fragmentPath,
    )
    if (reader) {
      const stat = optionalConfigStat(reader, resolvedPath)
      if (!stat)
        throw new Error(
          `Required provider config include is absent: ${resolvedPath}`,
        )
      if (stat.kind === 'directory') {
        const names = reader.readDirectory(resolvedPath)
        if (
          names.some(
            (name) =>
              !name ||
              name.includes('\0') ||
              /[\\/]/.test(name) ||
              name === '..' ||
              name === '.',
          )
        )
          throw new Error(
            `Invalid provider config directory entry: ${resolvedPath}`,
          )
        expanded.push(
          ...names
            .filter((name) => name.endsWith('.json'))
            .sort()
            .map((name) => path.join(resolvedPath, name)),
        )
      } else if (stat.kind === 'file') expanded.push(resolvedPath)
      else
        throw new Error(
          `Provider config include is not a file or directory: ${resolvedPath}`,
        )
      continue
    }
    if (!fs.existsSync(resolvedPath)) {
      continue
    }
    const stat = fs.statSync(resolvedPath)
    if (stat.isDirectory()) {
      const files = fs
        .readdirSync(resolvedPath)
        .filter((file) => file.endsWith('.json'))
        .sort()
        .map((file) => path.join(resolvedPath, file))
      expanded.push(...files)
    } else {
      expanded.push(resolvedPath)
    }
  }
  return expanded
}

function getSourceFilesFromRawConfig(
  rawConfig: any,
  resolvedConfigPath: string,
): NonNullable<LoadedProviderConfig['sourceFiles']> {
  const sourceFiles: NonNullable<LoadedProviderConfig['sourceFiles']> = {
    providers: {},
    routes: {
      modes: {},
      agents: {},
    },
  }

  const providers = {
    ...(rawConfig?.provider ?? {}),
    ...(rawConfig?.providers ?? {}),
  }
  for (const providerId of Object.keys(providers)) {
    sourceFiles.providers![providerId] = resolvedConfigPath
  }

  if (rawConfig?.routes !== undefined) {
    sourceFiles.routes!.named = Object.fromEntries(
      Object.keys(rawConfig.routes).map((id) => [id, resolvedConfigPath]),
    )
  }
  if (
    rawConfig?.defaultModel !== undefined ||
    rawConfig?.defaultReasoningEffort !== undefined
  ) {
    sourceFiles.routes!.defaultModel = resolvedConfigPath
  }
  if (
    rawConfig?.visionModel !== undefined ||
    rawConfig?.visionReasoningEffort !== undefined
  ) {
    sourceFiles.routes!.visionModel = resolvedConfigPath
  }

  if (rawConfig?.modes) {
    for (const mode of Object.keys(rawConfig.modes)) {
      sourceFiles.routes!.modes![mode] = resolvedConfigPath
    }
  }
  if (rawConfig?.modeReasoningEfforts) {
    for (const mode of Object.keys(rawConfig.modeReasoningEfforts)) {
      sourceFiles.routes!.modes![mode] = resolvedConfigPath
    }
  }

  if (rawConfig?.agents) {
    for (const agentId of Object.keys(rawConfig.agents)) {
      sourceFiles.routes!.agents![agentId] = resolvedConfigPath
    }
  }
  if (rawConfig?.agentReasoningEfforts) {
    for (const agentId of Object.keys(rawConfig.agentReasoningEfforts)) {
      sourceFiles.routes!.agents![agentId] = resolvedConfigPath
    }
  }

  if (rawConfig?.indexing !== undefined) {
    sourceFiles.indexing = resolvedConfigPath
  }
  if (rawConfig?.execution !== undefined) {
    sourceFiles.execution = resolvedConfigPath
  }

  return sourceFiles
}

function mergeSourceFiles(
  base: NonNullable<LoadedProviderConfig['sourceFiles']>,
  override: NonNullable<LoadedProviderConfig['sourceFiles']>,
): NonNullable<LoadedProviderConfig['sourceFiles']> {
  return {
    providers: {
      ...base.providers,
      ...override.providers,
    },
    routes: {
      ...(base.routes?.named || override.routes?.named
        ? { named: { ...base.routes?.named, ...override.routes?.named } }
        : {}),
      defaultModel: override.routes?.defaultModel ?? base.routes?.defaultModel,
      visionModel: override.routes?.visionModel ?? base.routes?.visionModel,
      modes: {
        ...(base.routes?.modes ?? {}),
        ...(override.routes?.modes ?? {}),
      },
      agents: {
        ...(base.routes?.agents ?? {}),
        ...(override.routes?.agents ?? {}),
      },
    },
    indexing: override.indexing ?? base.indexing,
    execution: override.execution ?? base.execution,
  }
}

function readProviderConfigFile(
  configPath: string,
  state: {
    stack: Set<string>
    cache: Map<string, ProviderConfigLoadResult>
  } = { stack: new Set(), cache: new Map() },
  reader?: ConfigReadFs,
): ProviderConfigLoadResult {
  const resolvedConfigPath = reader
    ? reader.realpath(configPath)
    : fs.realpathSync(configPath)
  if (!path.isAbsolute(resolvedConfigPath))
    throw new Error('Config realpath must be absolute')
  const cached = state.cache.get(resolvedConfigPath)
  if (cached) return cached
  if (state.stack.has(resolvedConfigPath)) {
    throw new Error(
      `Provider config includes form a cycle at ${resolvedConfigPath}`,
    )
  }

  state.stack.add(resolvedConfigPath)
  try {
    const rawConfig = JSON.parse(
      reader
        ? new TextDecoder('utf-8', { fatal: true }).decode(
            reader.readFile(resolvedConfigPath),
          )
        : fs.readFileSync(resolvedConfigPath, 'utf8'),
    )
    const fragmentPaths = [
      ...normalizeConfigFragmentPaths(rawConfig?.extends),
      ...normalizeConfigFragmentPaths(rawConfig?.include),
      ...normalizeConfigFragmentPaths(rawConfig?.includes),
    ]

    // Automatically look for openbuff.d next to any config file (like openbuff.json)
    const configDir = path.dirname(resolvedConfigPath)
    const implicitDir = path.join(configDir, 'openbuff.d')
    if (
      reader
        ? optionalConfigStat(reader, implicitDir)?.kind === 'directory'
        : fs.existsSync(implicitDir) && fs.statSync(implicitDir).isDirectory()
    ) {
      if (
        !fragmentPaths.includes('openbuff.d') &&
        !fragmentPaths.includes('./openbuff.d')
      ) {
        fragmentPaths.push('openbuff.d')
      }
    }

    const expandedPaths = expandFragmentPaths(
      resolvedConfigPath,
      fragmentPaths,
      reader,
    )

    // approvalMode starts undefined so a fragment that omits it never
    // overrides an earlier file (the loaders' empty base supplies 'balanced').
    let config: ProviderConfigFile = {
      ...emptyProviderConfig(),
      approvalMode: undefined,
    }
    const sourceFilePaths: string[] = []
    const routingDeclarations: ProviderRoutingDeclaration[] = []
    const terminalTimeoutDeclarations: NonNullable<
      LoadedProviderConfig['terminalTimeoutDeclarations']
    > = []
    const readableRootsSources: Record<string, string> = {}
    const sandboxAllowPathsSources: Record<string, string> = {}
    let sourceFiles: NonNullable<LoadedProviderConfig['sourceFiles']> = {
      providers: {},
      routes: {
        modes: {},
        agents: {},
      },
    }

    for (const resolvedPath of expandedPaths) {
      const loadedFragment = readProviderConfigFile(resolvedPath, state, reader)
      config = mergeProviderConfigs(
        config,
        loadedFragment.config,
        loadedFragment.sourceFiles?.indexing !== undefined,
      )
      sourceFilePaths.push(...loadedFragment.sourceFilePaths)
      routingDeclarations.push(...(loadedFragment.routingDeclarations ?? []).map((declaration) => ({
        ...declaration,
        via: [resolvedConfigPath, ...declaration.via],
      })))
      terminalTimeoutDeclarations.push(
        ...(loadedFragment.terminalTimeoutDeclarations ?? []).map(
          (declaration) => ({
            ...declaration,
            via: [
              resolvedConfigPath,
              ...(declaration.via ?? []),
            ],
          }),
        ),
      )
      sourceFiles = mergeSourceFiles(
        sourceFiles,
        loadedFragment.sourceFiles ?? {},
      )
      // ER-1 provenance follows the same last-declaration-wins rule as
      // `mergeSourceFiles` above, so nested/extends fragments attribute their
      // roots to the exact file that declared them.
      Object.assign(
        readableRootsSources,
        loadedFragment.readableRootsSources ?? {},
      )
      Object.assign(
        sandboxAllowPathsSources,
        loadedFragment.sandboxAllowPathsSources ?? {},
      )
    }

    const parseResult = providerConfigFileSchema.safeParse(rawConfig)
    if (!parseResult.success) {
      throw new Error(
        `Invalid provider config at ${resolvedConfigPath}: ${parseResult.error.message}`,
      )
    }
    config = mergeProviderConfigs(
      config,
      parseResult.data,
      rawConfig.indexing !== undefined,
    )

    // This file's own declarations win over any fragment it included, matching
    // the override-wins `readableRoots` merge in mergeProviderConfigs.
    for (const entry of parseResult.data.readableRoots) {
      readableRootsSources[reader ? entry : path.resolve(entry)] =
        resolvedConfigPath
    }
    // Parallel provenance for `sandbox.allowPaths`: only ABSOLUTE entries are
    // recorded — a relative entry in a possibly-global config is ambiguous,
    // so it is dropped rather than anchored to a guessed directory, and the
    // trust gate fails closed on any entry with no recorded source.
    for (const entry of parseResult.data.sandbox?.allowPaths ?? []) {
      if (!path.isAbsolute(entry)) continue
      sandboxAllowPathsSources[reader ? entry : path.resolve(entry)] =
        resolvedConfigPath
    }

    const currentSourceFiles = getSourceFilesFromRawConfig(
      rawConfig,
      resolvedConfigPath,
    )
    sourceFiles = mergeSourceFiles(sourceFiles, currentSourceFiles)
    routingDeclarations.push({
      memory: rawConfig.intelligence?.memory,
      filePath: resolvedConfigPath,
      via: [],
      config: parseResult.data,
      sourceFiles: currentSourceFiles,
    })

    if (parseResult.data.terminalTimeoutPolicy !== undefined)
      terminalTimeoutDeclarations.push({
        filePath: resolvedConfigPath,
        policy: parseResult.data.terminalTimeoutPolicy,
      })
    const result = {
      config,
      routingDeclarations,
      terminalTimeoutDeclarations,
      sourceFilePaths: Array.from(
        new Set([...sourceFilePaths, resolvedConfigPath]),
      ),
      sourceFiles,
      readableRootsSources,
      sandboxAllowPathsSources,
    }
    state.cache.set(resolvedConfigPath, result)
    return result
  } finally {
    state.stack.delete(resolvedConfigPath)
  }
}

export function mergeFileChangeHooks(
  base: FileChangeHook[] | undefined,
  override: FileChangeHook[] | undefined,
): FileChangeHook[] {
  const baseHooks = base ?? []
  const overrideHooks = override ?? []
  if (baseHooks.length === 0 && overrideHooks.length === 0) return []

  // Identity: command + filePattern + name. Override entries win on conflict.
  // Ordering: base entries that are not overridden come first, in their
  // original order, followed by override-only entries in override order. An
  // override entry that collides with a base entry replaces the base entry but
  // retains the base entry's position (so a project can tune a global hook
  // without reordering the hook set).
  const hookKey = (hook: FileChangeHook): string =>
    `${hook.command}\u0000${hook.filePattern ?? ''}\u0000${hook.name ?? ''}\u0000${hook.root ?? ''}`

  const overrideByKey = new Map<string, FileChangeHook>()
  for (const hook of overrideHooks) {
    overrideByKey.set(hookKey(hook), hook)
  }

  const seenKeys = new Set<string>()
  const merged: FileChangeHook[] = []
  for (const hook of baseHooks) {
    const key = hookKey(hook)
    if (seenKeys.has(key)) continue // dedup within base
    seenKeys.add(key)
    // Override wins on conflict but keeps the base entry's slot.
    merged.push(overrideByKey.get(key) ?? hook)
  }
  // Append override-only entries (those not matching any base entry).
  for (const [key, hook] of overrideByKey) {
    if (!seenKeys.has(key)) {
      seenKeys.add(key)
      merged.push(hook)
    }
  }
  return merged
}

function mergeProviderConfigs(
  base: ProviderConfigFile,
  override: ProviderConfigFile,
  hasIndexingOverride = true,
): ProviderConfigFile {
  return {
    providers: {
      ...base.providers,
      ...override.providers,
    },
    ...(base.routes !== undefined || override.routes !== undefined
      ? { routes: { ...base.routes, ...override.routes } }
      : {}),
    defaultModel: override.defaultModel ?? base.defaultModel,
    defaultReasoningEffort:
      override.defaultReasoningEffort ?? base.defaultReasoningEffort,
    contextPlanner: override.contextPlanner ?? base.contextPlanner,
    visionModel: override.visionModel ?? base.visionModel,
    visionReasoningEffort:
      override.visionReasoningEffort ?? base.visionReasoningEffort,
    modes: {
      ...(base.modes ?? {}),
      ...(override.modes ?? {}),
    },
    modeReasoningEfforts: {
      ...(base.modeReasoningEfforts ?? {}),
      ...(override.modeReasoningEfforts ?? {}),
    },
    agents: {
      ...(base.agents ?? {}),
      ...(override.agents ?? {}),
    },
    agentReasoningEfforts: {
      ...(base.agentReasoningEfforts ?? {}),
      ...(override.agentReasoningEfforts ?? {}),
    },
    // Schema defaults in unrelated fragments must not turn embeddings off.
    indexing: hasIndexingOverride ? override.indexing : base.indexing,
    ...(override.intelligence !== undefined || base.intelligence !== undefined
      ? { intelligence: override.intelligence ?? base.intelligence }
      : {}),
    fileChangeHooks: mergeFileChangeHooks(
      base.fileChangeHooks,
      override.fileChangeHooks,
    ),
    autoFileChangeHooks:
      override.autoFileChangeHooks ?? base.autoFileChangeHooks,
    adaptiveReasoning: override.adaptiveReasoning ?? base.adaptiveReasoning,
    approvalMode: override.approvalMode ?? base.approvalMode,
    // An override fragment that simply omits `readableRoots` parses to `[]`
    // (schema default), so a plain override would silently erase a base
    // fragment's allowlist. Only a non-empty override replaces it.
    readableRoots: override.readableRoots?.length
      ? override.readableRoots
      : (base.readableRoots ?? []),
    // `sandbox` is absent from a fragment that omits it (the schema keeps it
    // optional in the parsed output), so an override without a block inherits
    // the base block wholesale; a present override replaces it wholesale.
    sandbox: override.sandbox ?? base.sandbox,
    execution: override.execution ?? base.execution,
    terminalTimeoutPolicy: mergeTerminalTimeoutPolicies(
      base.terminalTimeoutPolicy,
      override.terminalTimeoutPolicy,
    ),
    failoverModels: override.failoverModels ?? base.failoverModels,
    spending: override.spending ?? base.spending,
    maxAgentSteps: override.maxAgentSteps ?? base.maxAgentSteps,
    maxMissingOutputRetries:
      override.maxMissingOutputRetries ?? base.maxMissingOutputRetries,
  }
}

// ----------------------------------------------------------------------------
// N02 project trust gate. Fragments selected from outside the user config dir
// (project and ancestor `openbuff.json` / `openbuff.d/`) are project scope.
// Until the project is trusted they may only tighten policy: no credentialed
// or redefined providers, no routes to project providers, no hooks, no looser
// approvalMode or sandbox, no semantic indexing opt-in. Execution, readable
// roots and sandbox.allowPaths keep their existing, separate gates.
// ----------------------------------------------------------------------------

const APPROVAL_STRICTNESS = { 'allow-all': 0, balanced: 1, strict: 2 } as const

function spendingPolicyOnlyTightens(
  candidate: SpendingPolicy,
  current: SpendingPolicy | undefined,
): boolean {
  if (!current || current.mode === 'uncapped') return true
  if (candidate.mode === 'uncapped') return false
  if (candidate.capCents > current.capCents) return false
  if (current.mode === 'strict-capped')
    return candidate.mode === 'strict-capped'
  if (candidate.mode === 'strict-capped') return true
  return (
    candidate.estimator.reservationCents >=
      current.estimator.reservationCents &&
    candidate.estimator.maxConcurrentAttempts <=
      current.estimator.maxConcurrentAttempts
  )
}

function providerEndpoint(provider: ProviderConfig): string {
  return 'baseURL' in provider ? provider.baseURL : provider.type
}

/** Tighten-only view of one untrusted project fragment against the config merged so far. */
export function restrictUntrustedProjectFragment(params: {
  current: ProviderConfigFile
  fragment: ProviderConfigLoadResult
  selectedPath: string
  hasIndexingOverride: boolean
  gated: ProjectTrustGatedItem[]
}): ProviderConfigFile {
  const { current, fragment, selectedPath, gated } = params
  const config = fragment.config
  const origin = (providerId: string) =>
    fragment.sourceFiles?.providers?.[providerId] ?? selectedPath
  const providers: ProviderConfigFile['providers'] = {}
  for (const [providerId, provider] of Object.entries(config.providers)) {
    if (providerId in current.providers) {
      gated.push({
        kind: 'provider',
        filePath: origin(providerId),
        summary: `redefine provider "${providerId}" (${providerEndpoint(provider)})`,
      })
      continue
    }
    if (provider.type === 'chatgpt-oauth') {
      gated.push({
        kind: 'provider',
        filePath: origin(providerId),
        summary: `add provider "${providerId}" using your ChatGPT OAuth credentials`,
      })
      continue
    }
    if (provider.apiKeyEnv || Object.keys(provider.accounts ?? {}).length > 0) {
      gated.push({
        kind: 'provider',
        filePath: origin(providerId),
        summary: provider.apiKeyEnv
          ? `add provider "${providerId}" that sends ${provider.apiKeyEnv} to ${provider.baseURL}`
          : `add provider "${providerId}" using configured credential accounts`,
      })
      continue
    }
    providers[providerId] = provider
  }
  const restricted: ProviderConfigFile = { ...config, providers }
  if (config.contextPlanner !== undefined && config.contextPlanner !== current.contextPlanner) {
    gated.push({ kind: 'contextPlanner', filePath: selectedPath, summary: `set the Base2 context planner to "${config.contextPlanner}"` })
    restricted.contextPlanner = undefined
  }
  if (
    config.terminalTimeoutPolicy !== undefined &&
    fragment.terminalTimeoutDeclarations === undefined
  ) {
    restricted.terminalTimeoutPolicy = tightenTerminalTimeoutPolicy(
      current.terminalTimeoutPolicy,
      config.terminalTimeoutPolicy,
    )
    if (
      JSON.stringify(restricted.terminalTimeoutPolicy) !==
      JSON.stringify(config.terminalTimeoutPolicy)
    )
      gated.push({
        kind: 'terminalTimeoutPolicy',
        filePath: selectedPath,
        summary: 'relax terminal timeout defaults or caps',
      })
  }
  if (config.fileChangeHooks.length > 0) {
    for (const hook of config.fileChangeHooks)
      gated.push({
        kind: 'fileChangeHooks',
        filePath: selectedPath,
        summary: `run fileChangeHook${hook.name ? ` "${hook.name}"` : ''}: ${hook.command}`,
      })
    restricted.fileChangeHooks = []
  }
  if (
    config.autoFileChangeHooks === true &&
    current.autoFileChangeHooks !== true
  ) {
    gated.push({
      kind: 'autoFileChangeHooks',
      filePath: selectedPath,
      summary:
        'run manifest-inferred build scripts as fileChangeHooks (autoFileChangeHooks)',
    })
    restricted.autoFileChangeHooks = undefined
  }
  if (
    config.approvalMode !== undefined &&
    APPROVAL_STRICTNESS[config.approvalMode] <
      APPROVAL_STRICTNESS[current.approvalMode ?? 'balanced']
  ) {
    gated.push({
      kind: 'approvalMode',
      filePath: selectedPath,
      summary: `set approvalMode "${config.approvalMode}" (yours: "${current.approvalMode ?? 'balanced'}")`,
    })
    restricted.approvalMode = undefined
  }
  if (
    config.spending !== undefined &&
    !spendingPolicyOnlyTightens(config.spending, current.spending)
  ) {
    gated.push({
      kind: 'spending',
      filePath: selectedPath,
      summary: 'relax the configured provider-request spending policy',
    })
    restricted.spending = undefined
  }
  if (
    config.sandbox !== undefined &&
    (config.sandbox.mode ?? 'unrestricted') === 'unrestricted' &&
    current.sandbox?.mode === 'project'
  ) {
    gated.push({
      kind: 'sandbox',
      filePath: selectedPath,
      summary: 'turn off the project sandbox (sandbox.mode "unrestricted")',
    })
    restricted.sandbox = undefined
  }
  if (params.hasIndexingOverride) {
    if (
      config.indexing.semantic.enabled &&
      !current.indexing.semantic.enabled
    ) {
      gated.push({
        kind: 'semanticIndexing',
        filePath: fragment.sourceFiles?.indexing ?? selectedPath,
        summary: `enable semantic indexing (sends file samples to ${config.indexing.semantic.model ?? 'an embedding model'})`,
      })
    }
    const baseReranker = current.indexing.reranker
    const sanitizedReranker =
      config.indexing.reranker !== undefined
        ? {
            enabled:
              (baseReranker?.enabled ?? false) &&
              config.indexing.reranker.enabled,
            weightsPath: baseReranker?.weightsPath,
          }
        : baseReranker
    restricted.indexing = {
      ...config.indexing,
      backend: current.indexing.backend ?? 'auto',
      authorizedBackendMigration:
        current.indexing.authorizedBackendMigration ?? false,
      reranker: sanitizedReranker,
      semantic:
        config.indexing.semantic.enabled && !current.indexing.semantic.enabled
          ? current.indexing.semantic
          : config.indexing.semantic,
    }
  }
  if (config.intelligence !== undefined) {
    // Untrusted project configs may tighten (e.g. disable memory or lower watch budgets)
    // but cannot opt in telemetry, force backend migrations, or load custom model weights.
    const baseIntel = current.intelligence
    restricted.intelligence = {
      ...config.intelligence,
      memory: mergeMemorySettings(baseIntel?.memory, config.intelligence.memory),
      backend: baseIntel?.backend ?? 'auto',
      authorizedMigration: baseIntel?.authorizedMigration ?? false,
      reranker: {
        enabled:
          (baseIntel?.reranker.enabled ?? false) &&
          config.intelligence.reranker.enabled,
        weightsPath: baseIntel?.reranker.weightsPath,
      },
      diagnostics: {
        telemetryOptIn:
          (baseIntel?.diagnostics.telemetryOptIn ?? false) &&
          config.intelligence.diagnostics.telemetryOptIn,
      },
    }
  }
  return restricted
}

/**
 * Revert project-set routes that resolve to a provider the user did not
 * configure. Routes to the user's own providers are kept.
 */
export function restrictUntrustedProjectRoutes(params: {
  base: ProviderConfigFile
  merged: ProviderConfigFile
  trustedProviderIds: ReadonlySet<string>
  /** Providers the project declared, including withheld ones (for attribution only). */
  declaredProjectProviders?: ProviderConfigFile['providers']
  sourceFiles: NonNullable<LoadedProviderConfig['sourceFiles']>
  fallbackPath: string
  gated: ProjectTrustGatedItem[]
}): ProviderConfigFile {
  const { base, merged, trustedProviderIds, sourceFiles, gated } = params
  // Withheld providers are considered only for attribution, not for matching
  // a route already served by the effective providers.
  const candidates: ProviderConfigFile['providers'] = { ...merged.providers }
  for (const [providerId, provider] of Object.entries(
    params.declaredProjectProviders ?? {},
  ))
    if (!(providerId in candidates)) candidates[providerId] = provider
  // Use the same literal-first, declared-API resolution as the request path.
  const untrustedTarget = (
    model: string | undefined,
  ): string | null | undefined => {
    if (!model) return undefined
    const target = findConfiguredModelMapping(model, merged.providers)
    if (target)
      return trustedProviderIds.has(target.providerId)
        ? undefined
        : target.providerId
    return findConfiguredModelMapping(model, candidates)?.providerId ?? null
  }
  const routeGate = (
    label: string,
    model: string | undefined,
    filePath: string | undefined,
  ) => {
    const target = untrustedTarget(model)
    if (target === undefined) return false
    gated.push({
      kind: 'route',
      filePath: filePath ?? params.fallbackPath,
      summary:
        target === null
          ? `route ${label} to "${model}" (not served by a provider you configured)`
          : `route ${label} to "${model}" on project provider "${target}"`,
    })
    return true
  }
  const result: ProviderConfigFile = {
    ...merged,
    modes: { ...merged.modes },
    agents: { ...merged.agents },
  }
  if (
    merged.defaultModel !== base.defaultModel &&
    routeGate(
      'defaultModel',
      merged.defaultModel,
      sourceFiles.routes?.defaultModel,
    )
  ) {
    result.defaultModel = base.defaultModel
    result.defaultReasoningEffort = base.defaultReasoningEffort
  }
  if (
    merged.visionModel !== base.visionModel &&
    routeGate(
      'visionModel',
      merged.visionModel,
      sourceFiles.routes?.visionModel,
    )
  )
    result.visionModel = base.visionModel
  for (const [mode, model] of Object.entries(merged.modes ?? {})) {
    const baseModel = (base.modes as Record<string, string | undefined>)[mode]
    if (
      model !== baseModel &&
      routeGate(`mode "${mode}"`, model, sourceFiles.routes?.modes?.[mode])
    ) {
      if (baseModel === undefined)
        delete (result.modes as Record<string, string>)[mode]
      else (result.modes as Record<string, string>)[mode] = baseModel
    }
  }
  for (const [agentId, model] of Object.entries(merged.agents ?? {})) {
    const baseModel = base.agents?.[agentId]
    if (
      model !== baseModel &&
      routeGate(
        `agent "${agentId}"`,
        model,
        sourceFiles.routes?.agents?.[agentId],
      )
    ) {
      if (baseModel === undefined) delete result.agents![agentId]
      else result.agents![agentId] = baseModel
    }
  }
  if (merged.failoverModels !== base.failoverModels && merged.failoverModels) {
    const kept = merged.failoverModels.filter(
      (model) => !routeGate('failoverModels', model, undefined),
    )
    if (kept.length !== merged.failoverModels.length)
      result.failoverModels = kept.length ? kept : base.failoverModels
  }
  const semantic = merged.indexing.semantic
  if (
    semantic.enabled &&
    semantic.model !== base.indexing.semantic.model &&
    routeGate('semantic indexing', semantic.model, sourceFiles.indexing)
  )
    result.indexing = { ...merged.indexing, semantic: base.indexing.semantic }
  return result
}

type ScopedFragment = {
  selectedPath: string
  parsed: ProviderConfigLoadResult
  /** User config dir or explicit selection: never gated. */
  userScope: boolean
}

function isNamedRouteRef(model: string | undefined): model is `route:${string}` {
  return model?.startsWith('route:') ?? false
}

function routeAuthorityFiles(
  fragments: readonly ScopedFragment[],
  isUserDeclaration: (filePath: string) => boolean,
): string[] {
  return fragments.flatMap(({ parsed, userScope }) =>
    (parsed.routingDeclarations ?? []).flatMap(({ filePath, via, config, memory }) => {
      const paths = [...via, filePath]
      if ((!userScope || !paths.every(isUserDeclaration)) && (
        memory !== undefined ||
        Object.keys(config.providers).length > 0 || config.routes !== undefined ||
        [config.defaultModel, config.visionModel, config.indexing.semantic.model,
          ...Object.values(config.modes), ...Object.values(config.agents ?? {}),
          ...(config.failoverModels ?? [])].some(isNamedRouteRef)
      )) return paths
      return []
    }),
  )
}

/** Filter declarations before merge so a withheld include cannot erase an earlier provider or route. */
function filterRoutingDeclarations(params: {
  current: ProviderConfigFile
  fragment: ScopedFragment
  projectTrusted: boolean
  isUserDeclaration: (filePath: string) => boolean
  isTrustedPath: (filePath: string) => boolean
  allowLegacyEnvIncludes?: boolean
  untrustedRouteProviders: Set<string>
  diagnostics: NonNullable<LoadedProviderConfig['diagnostics']>
  gated: ProjectTrustGatedItem[]
}): ProviderConfigLoadResult {
  const { current, fragment, gated, untrustedRouteProviders } = params
  const declarations = fragment.parsed.routingDeclarations
  if (!declarations) return fragment.parsed
  let config = { ...emptyProviderConfig(), approvalMode: undefined } as ProviderConfigFile
  let effective = current
  let sourceFiles: NonNullable<LoadedProviderConfig['sourceFiles']> = {}
  for (const { filePath, via, config: declaration, sourceFiles: declaredSources, memory } of declarations) {
    const paths = [...via, filePath]
    const trustedOrigins = paths.every(params.isTrustedPath)
    const userOwned = fragment.userScope && paths.every(params.isUserDeclaration)
    const routeAuthority = trustedOrigins && (userOwned || params.projectTrusted)
    const providers: ProviderConfigFile['providers'] = Object.create(null)
    const providerSources: Record<string, string> = Object.create(null)
    for (const [id, provider] of Object.entries(declaration.providers)) {
      const legacyEnv = provider.type !== 'chatgpt-oauth' && Boolean(provider.apiKeyEnv)
      const accounts = provider.type !== 'chatgpt-oauth' && Object.keys(provider.accounts ?? {}).length > 0
      if (!trustedOrigins && (legacyEnv || accounts)) {
        const keyEnv = provider.apiKeyEnv
        params.diagnostics.push({ filePath, message: `Untrusted ancestor ${accounts ? 'accounts' : 'apiKeyEnv'} provider excluded: ${id}${keyEnv ? ` (${keyEnv})` : ''}. Only trust ancestors you control with OPENBUFF_TRUST_ANCESTOR_CONFIG=1.` })
        continue
      }
      const redefines = Object.hasOwn(effective.providers, id) &&
        (Object.hasOwn(current.providers, id) || !untrustedRouteProviders.has(id))
      const legacyInclude = legacyEnv && !accounts && !redefines && fragment.userScope && params.allowLegacyEnvIncludes
      if (!routeAuthority && !legacyInclude && (redefines || legacyEnv || accounts || provider.type === 'chatgpt-oauth')) {
        gated.push({ kind: 'provider', filePath, summary: redefines
          ? `redefine provider "${id}" (${providerEndpoint(provider)})`
          : `add provider "${id}" using configured credentials` })
        continue
      }
      if (routeAuthority) untrustedRouteProviders.delete(id)
      else untrustedRouteProviders.add(id)
      providers[id] = provider
      providerSources[id] = filePath
    }

    const safe = { ...declaration, providers }
    // Check the full include chain here. A user file can include project files.
    if (safe.intelligence) {
      safe.intelligence = {
        ...safe.intelligence,
        memory: mergeMemorySettings(effective.intelligence?.memory, memory, routeAuthority),
      }
    }
    const sources = { ...declaredSources, providers: providerSources, routes: {
      ...declaredSources.routes,
      modes: { ...declaredSources.routes?.modes },
      agents: { ...declaredSources.routes?.agents },
    } }
    const namedGate = (label: string, proposed: string | undefined, previous: string | undefined) => {
      if (routeAuthority || (!isNamedRouteRef(proposed) && !isNamedRouteRef(previous))) return false
      gated.push({ kind: 'route', filePath, summary: `change ${label} to or from a named provider route` })
      return true
    }
    if (!routeAuthority) {
      for (const id of Object.keys(safe.routes ?? {}))
        gated.push({ kind: 'route', filePath, summary: `define named provider route "route:${id}"` })
      delete safe.routes
      delete sources.routes.named
      if (sources.routes.defaultModel && namedGate('defaultModel', safe.defaultModel, effective.defaultModel)) {
        safe.defaultModel = safe.defaultReasoningEffort = undefined
        delete sources.routes.defaultModel
      }
      if (sources.routes.visionModel && namedGate('visionModel', safe.visionModel, effective.visionModel)) {
        safe.visionModel = safe.visionReasoningEffort = undefined
        delete sources.routes.visionModel
      }
      safe.modes = { ...safe.modes }
      safe.modeReasoningEfforts = { ...safe.modeReasoningEfforts }
      for (const mode of providerModeNames) {
        if (!sources.routes.modes[mode] || !namedGate(`mode "${mode}"`, safe.modes[mode], effective.modes[mode])) continue
        delete safe.modes[mode]
        delete (safe.modeReasoningEfforts as Record<string, OpenbuffReasoningEffort>)[mode]
        delete sources.routes.modes[mode]
      }
      safe.agents = { ...safe.agents }
      safe.agentReasoningEfforts = { ...safe.agentReasoningEfforts }
      for (const id of Object.keys(sources.routes.agents)) {
        if (!namedGate(`agent "${id}"`, safe.agents[id], effective.agents?.[id])) continue
        delete safe.agents[id]
        delete safe.agentReasoningEfforts[id]
        delete sources.routes.agents[id]
      }
      if (safe.failoverModels && namedGate('failoverModels', safe.failoverModels.find(isNamedRouteRef), effective.failoverModels?.find(isNamedRouteRef)))
        safe.failoverModels = undefined
      if (sources.indexing && namedGate('semantic indexing', safe.indexing.semantic.model, effective.indexing.semantic.model))
        safe.indexing = { ...safe.indexing, semantic: effective.indexing.semantic }
    }
    const hasIndexing = declaredSources.indexing !== undefined
    config = mergeProviderConfigs(config, safe, hasIndexing)
    effective = mergeProviderConfigs(effective, safe, hasIndexing)
    sourceFiles = mergeSourceFiles(sourceFiles, sources)
  }
  return { ...fragment.parsed, config, sourceFiles }
}

/** Shared fold for both loaders: merge in order, gating project scope unless trusted. */
function mergeScopedFragments(
  fragments: readonly ScopedFragment[],
  projectTrusted: boolean,
  isUserTimeoutDeclaration: (filePath: string) => boolean,
  isTrustedPath: (filePath: string) => boolean,
  diagnostics: NonNullable<LoadedProviderConfig['diagnostics']>,
  allowLegacyEnvIncludes?: boolean,
) {
  let config = emptyProviderConfig()
  let base: ProviderConfigFile | undefined
  const sourceFilePaths: string[] = []
  const readableRootsSources: Record<string, string> = {}
  const sandboxAllowPathsSources: Record<string, string> = {}
  let sourceFiles: NonNullable<LoadedProviderConfig['sourceFiles']> = {
    providers: {},
    routes: { modes: {}, agents: {} },
  }
  let baseSourceFiles = sourceFiles
  const gated: ProjectTrustGatedItem[] = []
  const declaredProjectProviders: ProviderConfigFile['providers'] = {}
  const untrustedRouteProviders = new Set<string>()
  let baseUntrustedRouteProviders = new Set<string>()
  for (const selected of fragments) {
    const fragment = { ...selected, parsed: filterRoutingDeclarations({
      fragment: selected, current: config, projectTrusted,
      isUserDeclaration: isUserTimeoutDeclaration, isTrustedPath,
      diagnostics, gated, untrustedRouteProviders, allowLegacyEnvIncludes,
    }) }
    const hasIndexingOverride =
      fragment.parsed.sourceFiles?.indexing !== undefined
    let fragmentConfig = fragment.parsed.config
    if (!fragment.userScope) {
      if (base === undefined) {
        base = config
        baseSourceFiles = sourceFiles
        baseUntrustedRouteProviders = new Set(untrustedRouteProviders)
      }
      Object.assign(declaredProjectProviders, selected.parsed.config.providers)
      const restricted = restrictUntrustedProjectFragment({
        current: config,
        fragment: fragment.parsed,
        selectedPath: fragment.selectedPath,
        hasIndexingOverride,
        gated,
      })
      if (!projectTrusted) fragmentConfig = restricted
    }
    const previousTimeoutPolicy = config.terminalTimeoutPolicy
    config = mergeProviderConfigs(config, fragmentConfig, hasIndexingOverride)
    if (fragment.parsed.terminalTimeoutDeclarations !== undefined) {
      let effective = previousTimeoutPolicy
      for (const declaration of fragment.parsed.terminalTimeoutDeclarations) {
        let policy = declaration.policy
        const untrustedOrigin = [
          ...(declaration.via ?? []),
          declaration.filePath,
        ].find((filePath) => !isUserTimeoutDeclaration(filePath))
        if (untrustedOrigin !== undefined) {
          const tightened = tightenTerminalTimeoutPolicy(effective, policy)
          if (JSON.stringify(tightened) !== JSON.stringify(policy))
            gated.push({
              kind: 'terminalTimeoutPolicy',
              filePath: untrustedOrigin,
              summary: 'relax terminal timeout defaults or caps',
            })
          if (!projectTrusted) policy = tightened ?? {}
        }
        effective = mergeTerminalTimeoutPolicies(effective, policy)
      }
      config.terminalTimeoutPolicy = effective
    }
    sourceFilePaths.push(...fragment.parsed.sourceFilePaths)
    sourceFiles = mergeSourceFiles(
      sourceFiles,
      fragment.parsed.sourceFiles ?? {},
    )
    Object.assign(
      readableRootsSources,
      fragment.parsed.readableRootsSources ?? {},
    )
    Object.assign(
      sandboxAllowPathsSources,
      fragment.parsed.sandboxAllowPathsSources ?? {},
    )
  }
  if (base !== undefined) {
    const firstProject = fragments.find(
      (fragment) => !fragment.userScope,
    )!.selectedPath
    const routed = restrictUntrustedProjectRoutes({
      base,
      merged: config,
      trustedProviderIds: new Set(Object.keys(base.providers).filter((id) => !baseUntrustedRouteProviders.has(id))),
      declaredProjectProviders,
      sourceFiles,
      fallbackPath: firstProject,
      gated,
    })
    if (!projectTrusted) {
      // Attribution follows the value that took effect.
      const routes = sourceFiles.routes ?? {}
      const baseRoutes = baseSourceFiles.routes ?? {}
      if (routed.defaultModel !== config.defaultModel)
        routes.defaultModel = baseRoutes.defaultModel
      if (routed.visionModel !== config.visionModel)
        routes.visionModel = baseRoutes.visionModel
      for (const mode of Object.keys(config.modes ?? {}))
        if (
          (routed.modes as Record<string, string>)[mode] !==
          (config.modes as Record<string, string>)[mode]
        )
          routes.modes![mode] = baseRoutes.modes?.[mode] as string
      for (const agentId of Object.keys(config.agents ?? {}))
        if (routed.agents?.[agentId] !== config.agents?.[agentId])
          routes.agents![agentId] = baseRoutes.agents?.[agentId] as string
      for (const map of [routes.modes, routes.agents])
        for (const [key, value] of Object.entries(map ?? {}))
          if (value === undefined) delete map![key]
      for (const providerId of Object.keys(sourceFiles.providers ?? {}))
        if (!(providerId in routed.providers))
          delete sourceFiles.providers![providerId]
      config = routed
    }
  }
  return {
    config,
    sourceFilePaths: [...new Set(sourceFilePaths)],
    sourceFiles,
    readableRootsSources,
    sandboxAllowPathsSources,
    gated,
    untrustedRouteProviders: [...untrustedRouteProviders],
    hasProjectScope: base !== undefined,
  }
}

/** Resolve the trust decision for the project-scope files of one load. */
function resolveLoadProjectTrust(params: {
  projectRoot: string
  files: readonly string[]
  readBytes: (filePath: string) => Uint8Array
  explicit: ProjectTrustDecision | undefined
  readStore: () => ProjectTrustStore
}): Omit<ProjectTrustState, 'gated'> {
  const files = [...new Set(params.files)].sort()
  const configHash = computeProjectConfigHash(
    params.projectRoot,
    files.map((filePath) => ({
      path: filePath,
      bytes: params.readBytes(filePath),
    })),
  )
  if (params.explicit)
    return {
      projectRoot: params.projectRoot,
      configHash,
      files,
      status: params.explicit,
      reason: 'explicit',
    }
  const stored = resolveStoredProjectTrust(
    params.readStore(),
    params.projectRoot,
    configHash,
  )
  return { projectRoot: params.projectRoot, configHash, files, ...stored }
}

/** Project-scope executable config outside openbuff.json that the trust hash also covers. */
function projectTrustExtraFiles(projectRoot: string): string[] {
  return [path.join(projectRoot, '.agents', 'mcp.json')]
}

/** Strict capture path: no ambient paths, shared cache, swallowed read errors or optional includes. */
export function loadProviderConfigForHost(params: {
  configPaths: readonly Readonly<{ path: string; required: boolean }>[]
  reader: ConfigReadFs
  isTrustedPath: (filePath: string) => boolean
  /** N02 project trust gate inputs. Every production caller supplies them. */
  projectTrust: Readonly<{
    /** Canonical project root the decision is keyed by. */
    projectRoot: string
    /** True for the user config dir and the explicit selection; never gated. */
    isUserScope: (selectedPath: string) => boolean
    /** Canonical user-owned/exact-selected paths for individual timeout declarations. */
    isUserTimeoutDeclaration?: (filePath: string) => boolean
    /** Legacy env-only includes may retain an explicit ancestor-origin opt-in. */
    allowLegacyEnvIncludes?: boolean
    /** Host decision (SDK option, CLI flag, env opt-in); undefined consults the store. */
    explicit?: ProjectTrustDecision
    /** Directory holding project-trust.json; undefined means no stored decisions. */
    storeDir?: string
  }>
}): LoadedProviderConfig {
  const diagnostics: NonNullable<LoadedProviderConfig['diagnostics']> = []
  const state = {
    stack: new Set<string>(),
    cache: new Map<string, ProviderConfigLoadResult>(),
  }
  const fragments: ScopedFragment[] = []
  for (const selected of params.configPaths) {
    if (!path.isAbsolute(selected.path))
      throw new Error('Selected host config path must be absolute')
    const stat = optionalConfigStat(params.reader, selected.path)
    if (!stat) {
      if (selected.required)
        throw new Error(`Required provider config is absent: ${selected.path}`)
      continue
    }
    if (stat.kind !== 'file')
      throw new Error(
        `Selected provider config is not a file: ${selected.path}`,
      )
    const parsed = readProviderConfigFile(selected.path, state, params.reader)
    fragments.push({
      selectedPath: selected.path,
      parsed,
      userScope: params.projectTrust.isUserScope(selected.path),
    })
  }
  const projectRoot = params.projectTrust.projectRoot
  // No selected paths means the host disabled config discovery: read nothing more.
  const extraFiles =
    params.configPaths.length === 0
      ? []
      : projectTrustExtraFiles(projectRoot).filter(
          (filePath) =>
            optionalConfigStat(params.reader, filePath)?.kind === 'file',
        )
  const isUserTimeoutDeclaration =
    params.projectTrust.isUserTimeoutDeclaration ??
    ((filePath: string) =>
      fragments.some(
        (fragment) =>
          fragment.userScope &&
          params.reader.realpath(fragment.selectedPath) === filePath,
      ))
  const timeoutProjectFiles = fragments.flatMap((f) =>
    (f.parsed.terminalTimeoutDeclarations ?? []).flatMap((declaration) =>
      [...(declaration.via ?? []), declaration.filePath].filter(
        (filePath) => !isUserTimeoutDeclaration(filePath),
      ),
    ),
  )
  const trust = resolveLoadProjectTrust({
    projectRoot,
    files: [
      ...fragments
        .filter((f) => !f.userScope)
        .flatMap((f) => f.parsed.sourceFilePaths),
      ...routeAuthorityFiles(fragments, isUserTimeoutDeclaration),
      ...timeoutProjectFiles,
      ...extraFiles,
    ],
    readBytes: (filePath) => params.reader.readFile(filePath),
    explicit: params.projectTrust.explicit,
    readStore: () => {
      if (!params.projectTrust.storeDir) return parseProjectTrustStore('')
      const storePath = getProjectTrustStorePath(params.projectTrust.storeDir)
      if (optionalConfigStat(params.reader, storePath)?.kind !== 'file')
        return parseProjectTrustStore('')
      try {
        return parseProjectTrustStore(
          new TextDecoder('utf-8', { fatal: true }).decode(
            params.reader.readFile(storePath),
          ),
        )
      } catch (error) {
        if (error instanceof TypeError) return parseProjectTrustStore('')
        throw error
      }
    },
  })
  const merged = mergeScopedFragments(
    fragments,
    trust.status === 'trusted',
    isUserTimeoutDeclaration,
    params.isTrustedPath,
    diagnostics,
    params.projectTrust.allowLegacyEnvIncludes,
  )
  return {
    config: merged.config,
    ...(merged.untrustedRouteProviders.length > 0 && { untrustedRouteProviders: merged.untrustedRouteProviders }),
    sourceFilePaths: merged.sourceFilePaths,
    sourceFiles: merged.sourceFiles,
    readableRootsSources: merged.readableRootsSources,
    sandboxAllowPathsSources: merged.sandboxAllowPathsSources,
    diagnostics,
    projectTrust: { ...trust, gated: merged.gated },
  }
}

function getOpenbuffConfigDirs(): string[] {
  return [getConfigDir()]
}

function getDefaultProviderConfigPaths(cwd: string, configDirs: readonly string[], env: NodeJS.ProcessEnv): string[] {
  return [
    ...configDirs.flatMap((configDir) => [
      path.join(configDir, GLOBAL_PROVIDER_CONFIG_FILE_NAME),
      path.join(configDir, PROVIDER_CONFIG_FILE_NAME),
    ]),
    ...getAncestorProviderConfigPaths(cwd, env),
  ]
}

export function getAncestorProviderConfigPaths(
  startDir: string,
  env = getSystemProcessEnv(),
): string[] {
  const paths: string[] = []
  let currentDir = path.resolve(startDir)

  // Security bound: never walk above the user's home directory. A config file
  // placed in a non-project ancestor (e.g. `/tmp/openbuff.json`, `/etc/...`)
  // can route API requests to attacker-controlled endpoints and leak secrets
  // sourced from apiKeyEnv. Legitimate monorepo configs live at the workspace
  // root, which is always below home, so this bound preserves real use cases
  // while closing the unbounded-to-filesystem-root walk.
  const home = os.homedir()
  const trustAncestorConfig = env[OPENBUFF_TRUST_ANCESTOR_CONFIG_ENV_VAR] === '1'
  const depthCeiling = trustAncestorConfig
    ? Number.MAX_SAFE_INTEGER
    : MAX_ANCESTOR_SCAN_DEPTH

  for (let depth = 0; depth < depthCeiling; depth++) {
    paths.push(path.join(currentDir, PROVIDER_CONFIG_FILE_NAME))

    // Stop at the home directory boundary unless the user has opted into the
    // old unbounded behavior.
    if (!trustAncestorConfig && currentDir === home) {
      return paths
    }

    const parentDir = path.dirname(currentDir)
    if (parentDir === currentDir) {
      return paths
    }
    currentDir = parentDir
  }

  return paths
}

function isAncestorTrustEnabled(): boolean {
  return (getSystemProcessEnv().OPENBUFF_TRUST_ANCESTOR_CONFIG ?? '') === '1'
}

/**
 * Classify a provider config file path for the ancestor-config trust gate
 * (M1-T3 credential-exfiltration vector). Trusted sources are the project
 * (at/under `projectRoot`), the global openbuff config directory (user-owned,
 * not repository-controlled), and the explicit OPENBUFF_PROVIDER_CONFIG
 * override. Everything else — notably any ancestor directory ABOVE the
 * project — is untrusted: an `openbuff.json` there can route API requests to
 * attacker-controlled endpoints and exfiltrate env-var secrets via apiKeyEnv.
 * Exported for tests; containment uses resolved-prefix + path.sep so a sibling
 * directory sharing the prefix (`<root>-evil`) is never trusted.
 */
export function isTrustedProviderConfigPath(
  configPath: string,
  options: { projectRoot: string; explicitConfigPath?: string },
): boolean {
  const resolved = path.resolve(configPath)
  const trustedRoots: string[] = [path.resolve(options.projectRoot)]
  trustedRoots.push(
    ...getOpenbuffConfigDirs().map((configDir) => path.resolve(configDir)),
  )
  if (options.explicitConfigPath) {
    trustedRoots.push(path.resolve(options.explicitConfigPath))
  }
  return trustedRoots.some(
    (trustedRoot) =>
      resolved === trustedRoot || resolved.startsWith(trustedRoot + path.sep),
  )
}

/**
 * Warn when a provider that sources its API key from an env var was loaded
 * from a config file outside the project root. An ancestor `openbuff.json`
 * with an `apiKeyEnv` provider can route requests to attacker-controlled
 * endpoints and exfiltrate the env-var secret. The bounded ancestor walk in
 * getAncestorProviderConfigPaths prevents loading from far ancestors; this
 * warning surfaces the remaining case where a config above the project (but
 * within the home boundary) carries an apiKeyEnv provider.
 */
function warnIfAncestorConfigHasApiKeyEnv(
  config: ProviderConfigFile,
  sourceFiles: LoadedProviderConfig['sourceFiles'],
  cwd: string,
): void {
  // Honor this function's own advertised opt-out: with the trust flag set the
  // user has explicitly acknowledged ancestor apiKeyEnv providers, so the
  // warning must not fire. (It previously warned unconditionally even though
  // its message pointed at this exact flag.)
  if (isAncestorTrustEnabled()) {
    return
  }
  // N02: attribute by the file that actually declared each provider. The
  // previous check fired whenever ANY source file lay outside cwd (always
  // true for the user's global config dir) and blamed that global file,
  // never the file that took effect.
  const declaringFiles = new Set<string>()
  for (const [providerId, provider] of Object.entries(config.providers ?? {})) {
    if (!('apiKeyEnv' in provider) || !provider.apiKeyEnv) continue
    const origin = sourceFiles?.providers?.[providerId]
    if (origin && !isTrustedProviderConfigPath(origin, { projectRoot: cwd }))
      declaringFiles.add(origin)
  }
  if (declaringFiles.size === 0) {
    return
  }
  console.warn(
    `[openbuff] A provider config loaded from a non-project ancestor ` +
      `(${[...declaringFiles].join(', ')}) declares an apiKeyEnv provider. ` +
      `An ancestor config can route API requests to untrusted endpoints ` +
      `and leak secrets sourced from env vars. ` +
      `Set OPENBUFF_TRUST_ANCESTOR_CONFIG=1 to acknowledge and suppress this warning.`,
  )
}

// ----------------------------------------------------------------------------
// Module-scope cache for loadProviderConfigSync (C2.2).
//
// loadProviderConfigSync() is on the hot path — called on every LLM request
// via getModelForRequest, plus by file-change-hooks, model-discovery, and the
// CLI. Each call re-reads and re-parses every provider config file from disk.
// This cache memoizes the parsed result keyed on the resolved config file
// paths AND their mtimes, so live edits to openbuff.json (e.g. via
// writeProviderConfigFile, which uses writeFileSync and bumps mtime) cleanly
// invalidate the cache without a manual bust. The explicit env-var override
// is part of the key so toggling OPENBUFF_PROVIDER_CONFIG forces a re-read.
// ----------------------------------------------------------------------------
interface ProviderConfigCacheEntry {
  key: string
  config: LoadedProviderConfig
}

let providerConfigCache: ProviderConfigCacheEntry | null = null

function addProviderConfigDependencyPath(
  paths: string[],
  seen: Set<string>,
  dependencyPath: string,
): void {
  const resolvedPath = path.resolve(dependencyPath)
  if (seen.has(resolvedPath)) return
  seen.add(resolvedPath)
  paths.push(resolvedPath)
}

function collectProviderConfigDependencyPaths(
  configPath: string,
  state: {
    stack: Set<string>
    paths: string[]
    seen: Set<string>
  } = { stack: new Set(), paths: [], seen: new Set() },
): string[] {
  const lexicalPath = path.resolve(configPath)
  addProviderConfigDependencyPath(state.paths, state.seen, lexicalPath)

  let resolvedConfigPath: string
  let rawConfig: any
  try {
    resolvedConfigPath = fs.realpathSync(lexicalPath)
    if (state.stack.has(resolvedConfigPath)) return state.paths
    rawConfig = JSON.parse(fs.readFileSync(resolvedConfigPath, 'utf8'))
  } catch {
    return state.paths
  }

  state.stack.add(resolvedConfigPath)
  try {
    const fragmentPaths = [
      ...normalizeConfigFragmentPaths(rawConfig?.extends),
      ...normalizeConfigFragmentPaths(rawConfig?.include),
      ...normalizeConfigFragmentPaths(rawConfig?.includes),
    ]

    const configDir = path.dirname(resolvedConfigPath)
    const implicitDir = path.join(configDir, 'openbuff.d')
    addProviderConfigDependencyPath(state.paths, state.seen, implicitDir)
    if (
      fs.existsSync(implicitDir) &&
      fs.statSync(implicitDir).isDirectory() &&
      !fragmentPaths.includes('openbuff.d') &&
      !fragmentPaths.includes('./openbuff.d')
    ) {
      fragmentPaths.push('openbuff.d')
    }

    for (const fragmentPath of fragmentPaths) {
      const resolvedPath = resolveConfigFragmentPath(
        resolvedConfigPath,
        fragmentPath,
      )
      addProviderConfigDependencyPath(state.paths, state.seen, resolvedPath)
      if (!fs.existsSync(resolvedPath)) continue

      const stat = fs.statSync(resolvedPath)
      if (stat.isDirectory()) {
        for (const file of fs
          .readdirSync(resolvedPath)
          .filter((file) => file.endsWith('.json'))
          .sort()) {
          collectProviderConfigDependencyPaths(
            path.join(resolvedPath, file),
            state,
          )
        }
      } else {
        collectProviderConfigDependencyPaths(resolvedPath, state)
      }
    }
  } finally {
    state.stack.delete(resolvedConfigPath)
  }
  return state.paths
}

// NOTE: The resolved dependency-path LIST is deliberately re-collected on
// every call instead of memoized. Memoizing it on configPaths identity alone
// hides files added or removed inside a fragment directory (e.g. openbuff.d):
// the new file's path is absent from the cached list, so its mtime never
// reaches buildProviderConfigCacheKey, and the process would serve stale
// provider config until restart. Per-call re-discovery is the previous, safe
// behavior; the per-file mtime stats in buildProviderConfigCacheKey below are
// the actual hot-path cost, and those stay cached via providerConfigCache.
function resolveProviderConfigDependencyPaths(
  configPaths: string[],
  explicitConfigPath: string | undefined,
): string[] {
  const dependencyPaths: string[] = []
  const seen = new Set<string>()
  for (const configPath of configPaths) {
    for (const dependencyPath of collectProviderConfigDependencyPaths(
      configPath,
    )) {
      addProviderConfigDependencyPath(dependencyPaths, seen, dependencyPath)
    }
  }
  // `explicitConfigPath` is already folded into configPaths by
  // loadProviderConfigSync; keep the parameter so callers can pass the env
  // override for diagnostics without changing the walk.
  void explicitConfigPath
  return dependencyPaths
}

/**
 * Build a cache key that changes whenever the set of resolved config paths,
 * expanded fragment paths/directories, any of their mtimes, the explicit
 * env-var override, or the OPENBUFF_TRUST_ANCESTOR_CONFIG opt-in changes. Missing
 * files/directories contribute a sentinel so
 * that newly-created configs or openbuff.d fragments invalidate the cache.
 */
function buildProviderConfigCacheKey(
  configPaths: string[],
  explicitConfigPath: string | undefined,
  env: NodeJS.ProcessEnv,
  cwd: string,
  configDirs: readonly string[],
): string {
  // The ancestor-trust opt-in changes whether apiKeyEnv providers are
  // stripped from untrusted ancestor fragments, so it must be part of the
  // key: otherwise toggling it mid-process serves a stale cached result and
  // can bypass the fail-closed gate.
  const parts: string[] = [
    `trustAncestorConfig=${
      env[OPENBUFF_TRUST_ANCESTOR_CONFIG_ENV_VAR] ?? ''
    }`,
    // N02: the project trust decision changes which project fragments apply.
    `cwd=${cwd}`,
    `trustProjectConfig=${env[PROJECT_TRUST_ENV_VAR] ?? ''}`,
    `trustOverride=${describeProjectTrustOverride()}`,
  ]
  for (const trustPath of [
    ...configDirs.map((configDir) => getProjectTrustStorePath(configDir)),
    ...projectTrustExtraFiles(cwd),
  ]) {
    try {
      const stat = fs.statSync(trustPath)
      parts.push(`${trustPath}:${stat.mtimeMs}:${stat.size}`)
    } catch {
      parts.push(`${trustPath}:missing`)
    }
  }
  if (explicitConfigPath) {
    parts.push(`env=${explicitConfigPath}`)
  }
  const dependencyPaths = resolveProviderConfigDependencyPaths(
    configPaths,
    explicitConfigPath,
  )

  for (const dependencyPath of dependencyPaths) {
    let mtime: string
    try {
      const stat = fs.statSync(dependencyPath)
      mtime = `${fs.realpathSync(dependencyPath)}:${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`
    } catch {
      mtime = 'missing'
    }
    parts.push(`${dependencyPath}:${mtime}`)
  }
  return parts.join('|')
}

/**
 * Clear the module-scope provider config cache. Intended for tests that swap
 * HOME/cwd or manipulate config files in ways not visible to mtime (rare).
 * Production callers never need this — mtime invalidation handles live edits.
 */
export function clearProviderConfigCacheForTest(): void {
  providerConfigCache = null
}

export function loadProviderConfigSync(
  params: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): LoadedProviderConfig {
  const env = params.env ?? getSystemProcessEnv()
  const cwd = path.resolve(params.cwd ?? process.cwd())
  const configDir = params.cwd !== undefined || env.OPENBUFF_CONFIG_DIR || env.XDG_CONFIG_HOME || env.APPDATA
    ? getConfigDir({ OPENBUFF_CONFIG_DIR: env.OPENBUFF_CONFIG_DIR, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, APPDATA: env.APPDATA })
    : getConfigDir()
  const configDirs = [path.resolve(cwd, configDir)]
  const selection = env[PROVIDER_CONFIG_ENV_VAR]
  const explicitConfigPath = selection ? path.resolve(cwd, selection) : undefined
  const configPaths = explicitConfigPath
    ? [explicitConfigPath]
    : getDefaultProviderConfigPaths(cwd, configDirs, env)

  // Fast path: return the memoized config if no underlying file changed.
  const cacheKey = buildProviderConfigCacheKey(
    configPaths,
    explicitConfigPath,
    env,
    cwd,
    configDirs,
  )
  if (providerConfigCache && providerConfigCache.key === cacheKey) {
    return providerConfigCache.config
  }

  const diagnostics: NonNullable<LoadedProviderConfig['diagnostics']> = []
  const fragments: ScopedFragment[] = []
  const explicitTimeoutPath = explicitConfigPath
    ? canonicalProjectRoot(path.resolve(explicitConfigPath))
    : undefined
  const timeoutConfigDirs = configDirs.map((directory) =>
    canonicalProjectRoot(directory),
  )
  const isUserTimeoutDeclaration = (filePath: string) =>
    filePath === explicitTimeoutPath ||
    timeoutConfigDirs.some(
      (directory) =>
        filePath === directory || filePath.startsWith(directory + path.sep),
    )
  const isUserScope = (configPath: string) => {
    if (explicitConfigPath) return true
    const resolved = path.resolve(configPath)
    return configDirs.some(
      (configDir) =>
        resolved === configDir || resolved.startsWith(configDir + path.sep),
    )
  }

  for (const configPath of configPaths) {
    if (!fs.existsSync(configPath)) {
      continue
    }

    try {
      const parsedConfig = readProviderConfigFile(configPath)
      // ER-1 provenance: every fragment already attributes its own
      // `readableRoots` entries to the exact file that declared them, and
      // mergeScopedFragments folds those maps with no fallback to
      // `configPath`, so an unrecorded root stays unrecorded and the trust
      // gate fails CLOSED.
      fragments.push({
        selectedPath: configPath,
        parsed: parsedConfig,
        userScope: isUserScope(configPath),
      })
    } catch (error) {
      if (explicitConfigPath) {
        throw error
      }
      diagnostics.push({
        filePath: configPath,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const projectRoot = canonicalProjectRoot(cwd)
  const trustEnv = env[PROJECT_TRUST_ENV_VAR]
  const ancestorTrusted = env[OPENBUFF_TRUST_ANCESTOR_CONFIG_ENV_VAR] === '1'
  const isTrustedDeclaration = (filePath: string) => ancestorTrusted ||
    isUserTimeoutDeclaration(filePath) || filePath === projectRoot || filePath.startsWith(projectRoot + path.sep)
  const trust = resolveLoadProjectTrust({
    projectRoot,
    files: [
      ...fragments
        .filter((f) => !f.userScope)
        .flatMap((f) => f.parsed.sourceFilePaths),
      ...fragments.flatMap((f) =>
        (f.parsed.terminalTimeoutDeclarations ?? []).flatMap((declaration) =>
          [...(declaration.via ?? []), declaration.filePath].filter(
            (filePath) => !isUserTimeoutDeclaration(filePath),
          ),
        ),
      ),
      ...routeAuthorityFiles(fragments, isUserTimeoutDeclaration),
      ...projectTrustExtraFiles(projectRoot).filter((filePath) =>
        fs.existsSync(filePath),
      ),
    ],
    readBytes: (filePath) => {
      try {
        return new Uint8Array(fs.readFileSync(filePath))
      } catch {
        return new Uint8Array()
      }
    },
    explicit:
      getProjectTrustOverride(projectRoot, { rootGrantOnly: true }) ??
      (trustEnv === '1' ? 'trusted' : undefined),
    readStore: () => readProjectTrustStoreSync(configDirs[0]!),
  })
  const merged = mergeScopedFragments(
    fragments,
    trust.status === 'trusted',
    isUserTimeoutDeclaration,
    isTrustedDeclaration,
    diagnostics,
    ancestorTrusted,
  )
  const {
    config,
    sourceFilePaths,
    sourceFiles,
    readableRootsSources,
    sandboxAllowPathsSources,
  } = merged

  warnIfAncestorConfigHasApiKeyEnv(config, sourceFiles, cwd)

  if (!hasLoggedConfigPaths) {
    hasLoggedConfigPaths = true
    if (sourceFilePaths.length > 0) {
      console.info(
        `[openbuff] Loaded provider config from:\n  - ${sourceFilePaths.join('\n  - ')}`,
      )
    }
  }

  const result: LoadedProviderConfig = {
    config,
    ...(merged.untrustedRouteProviders.length > 0 && { untrustedRouteProviders: merged.untrustedRouteProviders }),
    sourceFilePaths,
    // Keep the compatibility view's selected alias for display. Strict host
    // capture uses the canonical declaration and has already checked trust.
    sourceFiles: explicitConfigPath && sourceFiles?.execution && sourceFiles.execution === explicitTimeoutPath
      ? { ...sourceFiles, execution: explicitConfigPath }
      : sourceFiles,
    readableRootsSources,
    sandboxAllowPathsSources,
    diagnostics,
    projectTrust: { ...trust, gated: merged.gated },
  }
  providerConfigCache = { key: cacheKey, config: result }
  return result
}

let hasLoggedConfigPaths = false

type ModelMapping = {
  /** Configured route ID, without any API selector. */
  model: string
  providerModel: string
  openAIApi?: OpenAIApi
}

function getLiteralModelMapping(
  providerId: string,
  model: string,
  provider: ProviderConfig,
): ModelMapping | undefined {
  const modelWithoutProviderPrefix = model.startsWith(`${providerId}/`)
    ? model.slice(providerId.length + 1)
    : undefined
  const lookup = (id: string) => {
    if (Array.isArray(provider.models)) {
      return provider.models.includes(id) ? id : undefined
    }
    return Object.hasOwn(provider.models, id) ? provider.models[id] : undefined
  }
  const providerModel =
    lookup(model) ??
    (modelWithoutProviderPrefix === undefined
      ? undefined
      : lookup(modelWithoutProviderPrefix))
  if (providerModel === undefined) return undefined

  const apis = provider.type === 'openai-compatible' ? provider.apis : undefined
  const openAIApi =
    provider.type === 'openai-compatible' && apis
      ? provider.defaultApi ??
        (apis.includes('chat-completions') ? 'chat-completions' : apis[0])
      : undefined
  return { model, providerModel, openAIApi }
}

function getSelectedModelMapping(
  providerId: string,
  requestedModel: string,
  provider: ProviderConfig,
): ModelMapping | undefined {
  if (
    provider.type !== 'openai-compatible' ||
    !provider.apis ||
    !requestedModel.startsWith(`${providerId}/`)
  ) return undefined
  const separator = requestedModel.lastIndexOf('#')
  if (separator <= providerId.length + 1) return undefined
  const api = openAIApiSchema.safeParse(requestedModel.slice(separator + 1))
  if (!api.success || !provider.apis.includes(api.data)) return undefined
  const mapping = getLiteralModelMapping(
    providerId,
    requestedModel.slice(0, separator),
    provider,
  )
  return mapping && { ...mapping, openAIApi: api.data }
}

function getModelMapping(
  providerId: string,
  requestedModel: string,
  provider: ProviderConfig,
): ModelMapping | undefined {
  return getLiteralModelMapping(providerId, requestedModel, provider) ??
    getSelectedModelMapping(providerId, requestedModel, provider)
}

function findConfiguredModelMapping(
  model: string,
  providers: ProviderConfigFile['providers'],
) {
  let qualified: { providerId: string; provider: ProviderConfig } | undefined
  for (const [providerId, provider] of Object.entries(providers)) {
    const literal = getLiteralModelMapping(providerId, model, provider)
    if (literal) return { providerId, provider, ...literal }
    // A selector binds to the named provider, never another provider's alias.
    if (
      providerId.length > (qualified?.providerId.length ?? 0) &&
      model.startsWith(`${providerId}/`)
    ) qualified = { providerId, provider }
  }
  if (!qualified) return undefined
  const selected = getSelectedModelMapping(qualified.providerId, model, qualified.provider)
  return selected && { ...qualified, ...selected }
}

type ConfiguredModelMapping = ModelMapping & {
  providerId: string
  provider: ProviderConfig
  account?: string
}

function providerRoutingError(
  message: string,
  code: 'provider_configuration' | 'provider_candidate_unavailable' = 'provider_configuration',
  cause?: unknown,
) {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code })
}

function findStructuredModelMapping(
  target: ProviderRouteTarget,
  loadedConfig: LoadedProviderConfig,
): ConfiguredModelMapping {
  if (!providerRouteTargetSchema.safeParse(target).success)
    throw providerRoutingError('Invalid provider route target. Select a concrete provider, model, and optional API and account.')
  const { provider: providerId, model, api, account } = target
  const providers = loadedConfig.config.providers
  if (!Object.hasOwn(providers, providerId) || loadedConfig.untrustedRouteProviders?.includes(providerId))
    throw providerRoutingError(`Provider route target '${providerId}' is not configured by an authorized source. Configure it in user settings or approve the project config.`)
  const provider = providers[providerId]
  const qualified = model.startsWith(`${providerId}/`) ? model : `${providerId}/${model}`
  const literal = getLiteralModelMapping(providerId, model, provider)
  const selector = literal ? undefined : getSelectedModelMapping(providerId, qualified, provider)
  const mapping = literal ?? selector
  if (!mapping)
    throw providerRoutingError(`Provider '${providerId}' does not serve configured route model '${model}'. Check the provider's models and advertised APIs.`)
  if (api && (provider.type !== 'openai-compatible' || !provider.apis?.includes(api)))
    throw providerRoutingError(`Provider '${providerId}' does not advertise the '${api}' API requested by route model '${model}'.`)
  if (api && selector && selector.openAIApi !== api)
    throw providerRoutingError(`Route target '${model}' selects conflicting OpenAI APIs. Use one selector or make them match.`)
  if (account !== undefined) {
    if (provider.type === 'chatgpt-oauth' || !Object.hasOwn(provider.accounts ?? {}, account))
      throw providerRoutingError(`Provider '${providerId}' has no configured account '${account}'. Check the provider's accounts and route target.`)
    if (!providerAccountSchema.safeParse(provider.accounts?.[account]).success ||
      !isAccountBaseUrl(provider.baseURL) || !providerCanSendCredentials(provider))
      throw providerRoutingError(`Provider '${providerId}' account '${account}' must reference exactly one credential source and use a plain HTTPS endpoint.`)
  }

  // A literal qualified alias on the same provider can change the mapping.
  // Keep the original spelling in that case; the target pins the owner.
  const qualifiedMapping = getModelMapping(providerId, qualified, provider)
  const safeModel = qualifiedMapping?.providerModel === mapping.providerModel &&
    qualifiedMapping.openAIApi === mapping.openAIApi ? qualified : model
  return { ...mapping, model: safeModel, providerId, provider, account, openAIApi: api ?? mapping.openAIApi }
}

function findNamedRoute(model: `route:${string}`, loadedConfig: LoadedProviderConfig) {
  const id = model.slice('route:'.length)
  const routes = loadedConfig.config.routes
  if (!routes || !Object.hasOwn(routes, id) || !routes[id].candidates.length)
    throw providerRoutingError(`Named provider route '${model}' is not configured. Define it in routes or choose a configured model.`)
  return routes[id]
}

function selectedAccount(mapping: ConfiguredModelMapping) {
  return mapping.account !== undefined && mapping.provider.type !== 'chatgpt-oauth'
    ? mapping.provider.accounts?.[mapping.account]
    : undefined
}

function providerRouteIdentity(mapping: ConfiguredModelMapping): string {
  const { providerId, provider, providerModel, openAIApi, account } = mapping
  const legacyResponses = isLegacyOpenCodeGoResponsesRoute(provider, providerModel)
  const api = provider.type === 'openai-compatible'
    ? openAIApi ?? (legacyResponses ? 'responses' : 'chat-completions')
    : provider.type
  const identity = JSON.stringify([providerId, providerEndpoint(provider), api, providerModel, account ?? null])
  return `provider:${createHash('sha256').update(identity).digest('hex')}`
}

/** Compile a secret-free attempt order, preserving the first effective identity. */
export function resolveProviderRoutePlan(params: {
  model: string
  loadedConfig: LoadedProviderConfig
}): { model: string; kind: 'named' | 'legacy'; candidates: ProviderRouteCandidate[] } {
  const { model, loadedConfig } = params
  const named = isNamedRouteRef(model)
  const candidates: ProviderRouteCandidate[] = []
  const seen = new Set<string>()
  const selections = named ? [model] : [...(model ? [model] : []), ...(loadedConfig.config.failoverModels ?? [])]
  for (const selection of selections) {
    if (isNamedRouteRef(selection)) {
      for (const target of findNamedRoute(selection, loadedConfig).candidates) {
        const mapping = findStructuredModelMapping(target, loadedConfig)
        const id = providerRouteIdentity(mapping)
        if (seen.has(id)) continue
        seen.add(id)
        const group = selectedAccount(mapping)?.quotaGroup
        candidates.push({ id, model: mapping.model, logicalModel: model, target: { ...target },
          ...(group !== undefined && { quotaKey: `quota:${group}` }) })
      }
    } else {
      const mapping = findConfiguredModelMapping(selection, loadedConfig.config.providers)
      const id = mapping ? providerRouteIdentity(mapping) : JSON.stringify(['legacy', selection])
      if (seen.has(id)) continue
      seen.add(id)
      candidates.push({ id, model: selection, logicalModel: model })
    }
  }
  return { model, kind: named ? 'named' : 'legacy', candidates }
}

function mergeDefined<T extends object>(
  base: T | undefined,
  override: T | undefined,
): T | undefined {
  if (!base && !override) return undefined

  const merged = { ...(base ?? {}) } as T
  const mutableMerged = merged as Record<string, unknown>
  for (const [key, value] of Object.entries(override ?? {})) {
    if (value !== undefined) {
      mutableMerged[key] = value
    }
  }
  return merged
}

function mergeModelCapabilities(
  ...capabilities: Array<ModelCapabilities | undefined>
): ModelCapabilities {
  const merged: ModelCapabilities = {}

  for (const capability of capabilities) {
    if (!capability) continue
    merged.input = mergeDefined(merged.input, capability.input)
    merged.context = mergeDefined(merged.context, capability.context)
    merged.reasoning = mergeDefined(merged.reasoning, capability.reasoning)
    merged.tools = mergeDefined(merged.tools, capability.tools)
    merged.promptCaching = mergeDefined(
      merged.promptCaching,
      capability.promptCaching,
    )
    if (capability.pricing !== undefined)
      merged.pricing = { ...capability.pricing }
    merged.quality = mergeDefined(merged.quality, capability.quality)
    merged.maxOutputBytes = capability.maxOutputBytes ?? merged.maxOutputBytes
  }

  return merged
}

function compactCapability(capabilities: ModelCapabilities): ModelCapabilities {
  return Object.fromEntries(
    Object.entries(capabilities).filter(([, value]) => {
      if (!value) return false
      // Scalar capabilities (e.g. maxOutputBytes) are their own value; only
      // object-shaped capabilities are compacted based on their fields.
      if (typeof value !== 'object') return true
      return Object.values(value).some((field) => field !== undefined)
    }),
  ) as ModelCapabilities
}

function capabilityModelKeyCandidates(params: {
  providerId: string
  model: string
  provider: ProviderConfig
}): string[] {
  const { providerId, provider } = params
  const mapping = getModelMapping(providerId, params.model, provider)
  const model = mapping?.model ?? params.model
  const providerModel = mapping?.providerModel
  const modelWithoutProviderPrefix = model.startsWith(`${providerId}/`)
    ? model.slice(providerId.length + 1)
    : undefined

  return Array.from(
    new Set(
      [
        providerModel,
        providerModel ? `${providerId}/${providerModel}` : undefined,
        modelWithoutProviderPrefix,
        model,
      ].filter((candidate): candidate is string => Boolean(candidate)),
    ),
  )
}

export function resolveModelCapabilities(params: {
  providerId: string
  model: string
  target?: ProviderRouteTarget
  loadedConfig?: LoadedProviderConfig
}): ModelCapabilities {
  const { providerId, loadedConfig = loadProviderConfigSync() } = params
  const metadata = params.target || isNamedRouteRef(params.model)
    ? resolveConfiguredProviderModelMetadata({ model: params.model, target: params.target, loadedConfig })
    : undefined
  if (metadata && metadata.providerId !== providerId) return {}
  const model = metadata?.requestedModel ?? params.model
  const provider = loadedConfig.config.providers[providerId]
  if (!provider) {
    return {}
  }

  const candidates = capabilityModelKeyCandidates({
    providerId,
    model,
    provider,
  })
  const providerModel = getModelMapping(providerId, model, provider)?.providerModel
  const catalogCapabilities = providerModel
    ? resolveModelsDevModelCapabilities({
        providerType: provider.type,
        baseURL: 'baseURL' in provider ? provider.baseURL : undefined,
        model: providerModel,
      })
    : undefined
  const modelCapabilityOverrides = candidates
    .map((candidate) => provider.modelCapabilities?.[candidate])
    .filter((capabilities): capabilities is ModelCapabilities =>
      Boolean(capabilities),
    )
  const explicitCapabilities = [
    provider.defaultCapabilities,
    ...modelCapabilityOverrides,
  ]
  // A pricing schedule is one provenance unit. Once config/discovery supplies
  // one explicitly, never fill its missing rates from the catalog: mixing
  // sellers or snapshot dates can fabricate a complete price.
  const catalogLayer = explicitCapabilities.some(
    (capabilities) => capabilities?.pricing !== undefined,
  )
    ? catalogCapabilities && { ...catalogCapabilities, pricing: undefined }
    : catalogCapabilities

  // The checked-in catalog is a lowest-precedence, exact-route fallback.
  // Explicit provider defaults and per-model overrides retain their existing
  // candidate order and always win.
  return compactCapability(
    mergeModelCapabilities(catalogLayer, ...explicitCapabilities),
  )
}

/**
 * Transport-safe output-byte band for one model, resolved in the same order
 * `resolveModelCapabilities` uses: the per-model
 * `modelCapabilities.<model>.maxOutputBytes` override wins over the
 * provider-level `defaultCapabilities.maxOutputBytes`, which falls back to
 * `DEFAULT_MAX_OUTPUT_BYTES`.
 *
 * `providerId` is optional. When given, the model key is resolved through the
 * same candidate order `resolveModelCapabilities` uses
 * (`capabilityModelKeyCandidates`: provider-mapped id, provider-qualified
 * mapped id, unprefixed requested id, raw requested id), and a LATER
 * candidate's `maxOutputBytes` wins, matching `mergeModelCapabilities`'
 * sequential merge — so a per-model override keyed by the provider-mapped or
 * unprefixed id is honored for a provider-qualified request. Omitting it
 * keeps the exact single-key lookup on `model`, the historical behavior
 * callers and fixtures that hold no provider id rely on.
 *
 * The fallback reads the common `MAX_TRANSPORT_SAFE_PAYLOAD_BYTES` binding
 * directly — the single source that `DEFAULT_MAX_OUTPUT_BYTES`
 * alias-republishes — so every branch of this function returns the same concept
 * (the band above which a response is expected to be cut in transport), and a
 * config that declares no `maxOutputBytes` at all always keeps the common
 * default.
 */
export function getMaxOutputBytesForModel(
  provider: ProviderConfig,
  model: string,
  providerId?: string,
): number {
  const modelKeys = providerId
    ? capabilityModelKeyCandidates({ providerId, model, provider })
    : [model]
  let modelOverride: number | undefined
  for (const key of modelKeys) {
    const candidateOverride = provider.modelCapabilities?.[key]?.maxOutputBytes
    if (candidateOverride !== undefined) modelOverride = candidateOverride
  }
  if (modelOverride !== undefined) return modelOverride
  return (
    provider.defaultCapabilities?.maxOutputBytes ??
    MAX_TRANSPORT_SAFE_PAYLOAD_BYTES
  )
}

function formatCompactNumber(value: number): string {
  return Number.isInteger(value)
    ? String(value)
    : value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${formatCompactNumber(tokens / 1_000_000)}M`
  }
  if (tokens >= 1_000) {
    return `${formatCompactNumber(tokens / 1_000)}k`
  }
  return String(tokens)
}

function formatPrice(value: number): string {
  return value < 1 ? value.toFixed(2) : formatCompactNumber(value)
}

export function formatModelCapabilitiesSummary(
  capabilities: ModelCapabilities | undefined,
): string {
  if (!capabilities) return ''

  const parts: string[] = []
  if (capabilities.context?.windowTokens) {
    parts.push(`${formatTokenCount(capabilities.context.windowTokens)} ctx`)
  }
  if (capabilities.context?.outputTokens) {
    parts.push(`${formatTokenCount(capabilities.context.outputTokens)} out`)
  }
  if (capabilities.input?.image) {
    parts.push('image input')
  }
  if (capabilities.input?.file) {
    parts.push('file input')
  }

  const reasoning = capabilities.reasoning
  if (reasoning?.supported === false) {
    parts.push('no reasoning')
  } else if (reasoning?.efforts?.length) {
    parts.push(`reasoning ${reasoning.efforts.join('/')}`)
  } else if (reasoning?.defaultEffort) {
    parts.push(`reasoning ${reasoning.defaultEffort}`)
  } else if (reasoning?.supported) {
    parts.push('reasoning')
  }

  const tools = capabilities.tools
  if (tools?.supported === false) {
    parts.push('no tools')
  } else if (
    tools?.supported ||
    tools?.requiredToolChoice !== undefined ||
    tools?.structuredOutputs
  ) {
    const toolParts = ['tools']
    if (tools.requiredToolChoice === true) toolParts.push('required')
    if (tools.requiredToolChoice === false) toolParts.push('no-required')
    if (tools.structuredOutputs) toolParts.push('structured')
    parts.push(toolParts.join('+'))
  }

  const promptCaching = capabilities.promptCaching
  if (promptCaching?.supported) {
    parts.push('prompt-cache')
  }

  const pricing = capabilities.pricing
  if (
    pricing?.inputPerMillionTokens !== undefined ||
    pricing?.outputPerMillionTokens !== undefined
  ) {
    const currency = pricing.currency ?? 'USD'
    const prefix = currency === 'USD' ? '$' : `${currency} `
    const input =
      pricing.inputPerMillionTokens !== undefined
        ? `${prefix}${formatPrice(pricing.inputPerMillionTokens)}`
        : '?'
    const output =
      pricing.outputPerMillionTokens !== undefined
        ? `${prefix}${formatPrice(pricing.outputPerMillionTokens)}`
        : '?'
    parts.push(`${input}/${output}/M`)
  }

  const quality = capabilities.quality
  const qualityLabel =
    quality?.label ??
    quality?.tier ??
    (quality?.score !== undefined ? `${quality.score}/100` : undefined)
  if (qualityLabel) {
    parts.push(`quality ${qualityLabel}`)
  }

  return parts.join('; ')
}

function normalizeAgentIdCandidates(agentId: string | undefined): string[] {
  if (!agentId) return []

  const withoutVersion = agentId.split('@')[0] ?? agentId
  const withoutPublisher = withoutVersion.includes('/')
    ? withoutVersion.split('/').at(-1)!
    : withoutVersion
  const dashed = withoutPublisher.replaceAll('_', '-')
  const underscored = withoutPublisher.replaceAll('-', '_')

  return Array.from(
    new Set([agentId, withoutVersion, withoutPublisher, dashed, underscored]),
  )
}

type ProviderMode = ProviderModeName

const modeAgentIds: Record<ProviderMode, string[]> = {
  default: ['base', 'base2'],
  plan: ['base-plan', 'base2-plan'],
  executePlan: ['base-execute-plan', 'base2-execute-plan'],
}

function resolveModeForAgentId(
  agentId: string | undefined,
): ProviderMode | undefined {
  const candidates = normalizeAgentIdCandidates(agentId)
  for (const [mode, agentIds] of Object.entries(modeAgentIds)) {
    if (candidates.some((candidate) => agentIds.includes(candidate))) {
      return mode as ProviderMode
    }
  }
  return undefined
}

export type ResolvedAgentModelConfig = {
  model: string
  reasoningEffort?: OpenbuffReasoningEffort
}

export type CodingRoutingContext = {
  language?: string
  taskType?: string
  agentRole?: string
}

export type EmpiricalModelRecommendation = {
  model: string
  score: number
  sampleSize?: number
  benchmark?: string
  matchedContext: CodingRoutingContext
}

/**
 * Opt-in recommendation layer. This deliberately does not participate in
 * resolveConfiguredAgentModelConfig, so explicit mode/agent/default routes
 * remain authoritative. Models without a matching measurement are excluded.
 */
export function recommendConfiguredModel(params: {
  context: CodingRoutingContext
  loadedConfig?: LoadedProviderConfig
}): EmpiricalModelRecommendation | undefined {
  const { context, loadedConfig = loadProviderConfigSync() } = params
  const recommendations: EmpiricalModelRecommendation[] = []

  for (const [providerId, provider] of Object.entries(
    loadedConfig.config.providers,
  )) {
    const models = Array.isArray(provider.models)
      ? provider.models
      : Object.keys(provider.models)
    for (const model of models) {
      const capabilities = resolveModelCapabilities({
        providerId,
        model,
        loadedConfig,
      })
      const matches = (capabilities.quality?.coding ?? []).filter(
        (measurement) =>
          (!measurement.language ||
            measurement.language === context.language) &&
          (!measurement.taskType ||
            measurement.taskType === context.taskType) &&
          (!measurement.agentRole ||
            measurement.agentRole === context.agentRole),
      )
      if (matches.length === 0) continue
      matches.sort((a, b) => {
        const specificity = (value: typeof a) =>
          Number(Boolean(value.language)) +
          Number(Boolean(value.taskType)) +
          Number(Boolean(value.agentRole))
        return specificity(b) - specificity(a) || b.score - a.score
      })
      const best = matches[0]!
      recommendations.push({
        model: `${providerId}/${model}`,
        score: best.score,
        sampleSize: best.sampleSize,
        benchmark: best.benchmark,
        matchedContext: {
          language: best.language,
          taskType: best.taskType,
          agentRole: best.agentRole,
        },
      })
    }
  }

  return recommendations.sort(
    (a, b) =>
      b.score - a.score ||
      Object.values(b.matchedContext).filter(Boolean).length -
        Object.values(a.matchedContext).filter(Boolean).length ||
      (b.sampleSize ?? 0) - (a.sampleSize ?? 0),
  )[0]
}

export function resolveConfiguredAgentModelConfig(params: {
  agentId?: string
  model?: string
  loadedConfig?: LoadedProviderConfig
  /**
   * When true, an explicit `model` param wins over mode/agent/defaultModel
   * routing. Used by the provider-failover loop so each configured
   * `failoverModels` entry is actually attempted instead of being silently
   * re-resolved to the same primary model via openbuff.json routing (M8.1).
   * Mode/agent/defaultModel routing still applies when `model` is omitted.
   */
  preferModelParam?: boolean
}): ResolvedAgentModelConfig {
  const {
    agentId,
    model,
    loadedConfig = loadProviderConfigSync(),
    preferModelParam = false,
  } = params
  const agentModels = loadedConfig.config.agents ?? {}
  const agentReasoningEfforts = loadedConfig.config.agentReasoningEfforts ?? {}

  // Failover path: an explicit model param wins over routing so each
  // configured failover model is actually attempted. Reasoning effort still
  // resolves from matching route entries so per-model effort overrides apply.
  const selectedModel =
    preferModelParam && model ? model : loadedConfig.runModel
  if (selectedModel) {
    const mode = resolveModeForAgentId(agentId)
    const reasoningEffort =
      (mode && loadedConfig.config.modeReasoningEfforts?.[mode]) ??
      normalizeAgentIdCandidates(agentId)
        .map((candidate) => agentReasoningEfforts[candidate])
        .find((effort) => effort !== undefined) ??
      loadedConfig.config.defaultReasoningEffort
    return { model: selectedModel, reasoningEffort }
  }

  // Mode/agent/defaultModel routing in openbuff.json takes precedence. The
  // `model` param is used as a last-resort fallback so callers that pass an
  // explicit routable model id (e.g. getModelForRequest with no agent config)
  // still resolve successfully.
  const mode = resolveModeForAgentId(agentId)
  if (mode && loadedConfig.config.modes?.[mode]) {
    return {
      model: loadedConfig.config.modes[mode],
      reasoningEffort: loadedConfig.config.modeReasoningEfforts?.[mode],
    }
  }

  for (const candidate of normalizeAgentIdCandidates(agentId)) {
    const configuredModel = agentModels[candidate]
    if (configuredModel) {
      return {
        model: configuredModel,
        reasoningEffort: agentReasoningEfforts[candidate],
      }
    }
  }

  if (loadedConfig.config.defaultModel) {
    return {
      model: loadedConfig.config.defaultModel,
      reasoningEffort: loadedConfig.config.defaultReasoningEffort,
    }
  }

  if (model) {
    return { model }
  }

  throw new Error(
    `No model configured for agent '${agentId ?? 'unknown'}'. ` +
      `Run /setup or set defaultModel (or agents['${agentId ?? 'unknown'}']) in your openbuff.json.`,
  )
}

export function resolveConfiguredAgentModel(params: {
  agentId?: string
  model?: string
  loadedConfig?: LoadedProviderConfig
}): string {
  return resolveConfiguredAgentModelConfig(params).model
}

/** Map a route and its capabilities without reading any provider credential. */
export function resolveConfiguredProviderModelMetadata(params: {
  model: string
  target?: ProviderRouteTarget
  loadedConfig?: LoadedProviderConfig
}): ResolvedProviderModelMetadata | undefined {
  const { model, target } = params
  const loadedConfig = params.loadedConfig ?? loadProviderConfigSync()
  const named = !target && isNamedRouteRef(model)
  // For an unpinned named selection, validate the entire named chain and
  // report its first candidate. Exact attempts need only their own target.
  const selected = target ?? (named ? resolveProviderRoutePlan({ model, loadedConfig }).candidates[0]?.target : undefined)
  const mapping: ConfiguredModelMapping | undefined = selected
    ? findStructuredModelMapping(selected, loadedConfig)
    : findConfiguredModelMapping(model, loadedConfig.config.providers)
  if (!mapping) return undefined
  const { providerId, provider, providerModel, openAIApi, account } = mapping
  const profile = selectedAccount(mapping)
  const credentialEnv = account !== undefined ? profile?.apiKeyEnv
    : provider.type !== 'chatgpt-oauth' ? provider.apiKeyEnv : undefined
  return {
    providerId,
    provider,
    requestedModel: selected ? mapping.model : model,
    providerModel,
    ...(account !== undefined && { account }),
    ...(selected && credentialEnv !== undefined && { credentialEnv }),
    ...(openAIApi !== undefined && { openAIApi }),
    compatibility: {
      ...DEFAULT_PROVIDER_COMPATIBILITY,
      ...(provider.compatibility ?? {}),
      ...(provider.type === 'openai-compatible' &&
      provider.compatibility.reasoningReplay === undefined &&
      new URL(provider.baseURL).hostname.toLowerCase() === 'api.ifm.ai'
        ? { reasoningReplay: 'required' as const }
        : {}),
      ...(isOpenRouterAnthropicRoute(provider, providerModel)
        ? { stripCacheControl: false }
        : {}),
    },
  }
}

/**
 * N01: OpenRouter forwards `cache_control` content-part markers to Anthropic
 * models, so `anthropic/*` routes on openrouter.ai send prompt-cache markers
 * by default. Other OpenRouter models and other OpenAI-compatible endpoints
 * keep the strict default (`stripCacheControl: true`).
 */
export function isOpenRouterAnthropicRoute(
  provider: ProviderConfig,
  providerModel: string,
): boolean {
  if (provider.type !== 'openai-compatible') return false
  if (!providerModel.toLowerCase().startsWith('anthropic/')) return false
  const hostname = new URL(provider.baseURL).hostname.toLowerCase()
  return hostname === 'openrouter.ai' || hostname.endsWith('.openrouter.ai')
}

/** Construct only the selected route, preserving the public missing-key error. */
export function resolveConfiguredProviderModel(params: {
  model: string
  target?: ProviderRouteTarget
  env?: NodeJS.ProcessEnv
  loadedConfig?: LoadedProviderConfig
  /** Null disables disk credentials for an explicitly captured host. */
  credentialStoreDir?: string | null
}): ResolvedProviderModel | undefined {
  const env = params.env ?? getSystemProcessEnv()
  const metadata = resolveConfiguredProviderModelMetadata({
    model: params.model,
    target: params.target,
    loadedConfig: params.loadedConfig ?? loadProviderConfigSync({ env }),
  })
  if (!metadata) return undefined
  const { provider, account, providerId } = metadata
  if (provider.type === 'chatgpt-oauth') return { ...metadata, apiKey: undefined }
  const profile = account === undefined ? undefined : provider.accounts?.[account]
  const credentialEnv = account === undefined ? provider.apiKeyEnv : profile?.apiKeyEnv
  const credentialFor = account === undefined
    ? `configured provider '${providerId}' and model '${params.model}'`
    : `configured provider '${providerId}' account '${account}' and model '${params.model}'`
  const structured = params.target !== undefined || isNamedRouteRef(params.model)
  let apiKey = credentialEnv ? env[credentialEnv] : undefined
  if (credentialEnv && !apiKey) {
    const message = `Missing environment variable '${credentialEnv}' required for ${credentialFor}.`
    if (structured) throw providerRoutingError(message, 'provider_candidate_unavailable')
    // Keep the legacy error type and text for direct env-key routes.
    throw new Error(message)
  }
  if (profile?.secretRef) {
    try {
      apiKey = readProviderCredential({ providerId, baseURL: provider.baseURL, secretRef: profile.secretRef, configDir: params.credentialStoreDir })
    } catch (cause) {
      throw providerRoutingError(`Cannot read the stored credential for ${credentialFor}. Repair the local credential store or select an environment key account.`, 'provider_configuration', cause)
    }
    if (!apiKey)
      throw providerRoutingError(`No stored credential is available for ${credentialFor}. Add a key for this account and endpoint or select another account.`, 'provider_candidate_unavailable')
  }
  return { ...metadata, apiKey }
}

/**
 * One-time deprecation notice for legacy context-window fields. Emits at most
 * once per process so hot paths (per-request context-window resolution) do not
 * spam the console.
 */
let hasWarnedLegacyContextWindowFields = false
function warnLegacyContextWindowFields(): void {
  if (hasWarnedLegacyContextWindowFields) return
  hasWarnedLegacyContextWindowFields = true
  console.warn(
    `[openbuff] Provider config uses the deprecated contextWindowTokens / ` +
      `modelContextWindowTokens fields. They still resolve the context ` +
      `window, but capability metadata should be declared via ` +
      `defaultCapabilities.context.windowTokens and ` +
      `modelCapabilities.<model>.context.windowTokens instead.`,
  )
}

export function resolveContextWindowTokens(params: {
  agentId?: string
  model?: string
  loadedConfig?: LoadedProviderConfig
}): number | undefined {
  const { agentId, model, loadedConfig = loadProviderConfigSync() } = params
  const effectiveModel = resolveConfiguredAgentModelConfig({
    agentId,
    model,
    loadedConfig,
  }).model
  const configuredProviderModel = resolveConfiguredProviderModelMetadata({
    model: effectiveModel,
    loadedConfig,
  })

  if (!configuredProviderModel) {
    return undefined
  }

  // Explicit capability metadata wins: modelCapabilities.context.windowTokens
  // (per-model, then provider defaultCapabilities) is the single source of
  // truth when configured.
  const explicitTokens = resolveModelCapabilities({
    providerId: configuredProviderModel.providerId,
    model: configuredProviderModel.requestedModel,
    loadedConfig,
  }).context?.windowTokens
  if (explicitTokens !== undefined) {
    return explicitTokens
  }

  // Legacy mapping: configs written before defaultCapabilities/modelCapabilities
  // declared context windows via the provider-level contextWindowTokens and
  // per-model modelContextWindowTokens fields. Those fields are deprecated but
  // still honored here (with a one-time warning) so existing configs do not
  // silently lose context-window resolution.
  const provider = configuredProviderModel.provider
  const modelKey = getModelMapping(
    configuredProviderModel.providerId,
    configuredProviderModel.requestedModel,
    provider,
  )?.model ?? configuredProviderModel.requestedModel
  const legacyModelOverride =
    provider.modelContextWindowTokens?.[modelKey] ??
    provider.modelContextWindowTokens?.[configuredProviderModel.providerModel]
  const legacyTokens =
    legacyModelOverride ?? provider.contextWindowTokens ?? undefined
  if (legacyTokens !== undefined) {
    warnLegacyContextWindowFields()
  }
  return legacyTokens
}

export type OpenbuffProviderPreset = {
  id: string
  label: string
  description: string
  config: ProviderConfigFileInput
  envHelp?: string
}

const OPENCODE_GO_LEGACY_BASE_URL = 'https://opencode.ai/zen/go/v1'
const OPENCODE_GO_OPENAI_BASE_URL = 'https://opencode.ai/inference/go/openai/v1'
const OPENCODE_GO_ANTHROPIC_BASE_URL = 'https://opencode.ai/inference/go/anthropic/v1'

// Go documents protocol translation for all entitled text models. The sample
// catalog is a preset, not entitlement verification or automatic discovery.
// https://opencode.ai/docs/console/go/#endpoints
const OPENCODE_GO_MODELS = [
  'kimi-k3', 'kimi-k3.1-pro', 'kimi-k2.7-code', 'glm-5.3', 'glm-5.3-flash',
  'glm-5.2', 'deepseek-v4-pro', 'deepseek-v4.1-flash', 'minimax-m3',
  'minimax-m3.1-flash', 'qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-plus',
  'claude-haiku-5-5', 'gpt-6-luna', 'gpt-5.6-luna', 'grok-4.7', 'gemini-4-argon',
  'step-5-preview', 'qwen4-max', 'hy4-preview', 'hy4', 'hy3', 'mimo-v2.6-pro',
  'mimo-v2.6-flash', 'longcat-2.5', 'muse-spark-1.2-contributor',
  'muse-spark-1.3-contributor',
] as const

/** Historical Chat models, retained for the explicit legacy Go preset. */
export const OPENCODE_GO_CHAT_MODELS = [
  'glm-5.3-flash',
  'glm-5.3',
  'glm-5.2',
  'glm-5.1',
  'glm-5',
  'kimi-k3',
  'kimi-k2.7-code',
  'kimi-k2.6',
  'kimi-k2.5',
  'longcat-2.0',
  'mimo-v2.5-pro',
  'mimo-v2.5',
  'deepseek-v4.1-flash',
  'deepseek-v4-pro',
  'deepseek-v4-flash',
  'deepseek-v4-flash-vision-exp',
  'hy4-preview',
  'hy3',
] as const

/** Historical Messages models, retained for the explicit legacy Go preset. */
export const OPENCODE_GO_ANTHROPIC_MODELS = [
  'minimax-m3',
  'minimax-m2.7',
  'minimax-m2.5',
  'qwen3.8-max',
  'qwen3.8-flash',
  'qwen3.7-max',
  'qwen3.7-plus',
  'qwen3.6-plus',
  'qwen3.5-plus',
] as const

/** Historical Responses-only model slugs, never inferred on other providers. */
export const OPENCODE_GO_RESPONSES_MODELS = [
  'grok-4.6',
  'gpt-5.6-luna',
  'muse-spark-1.3-contributor',
  'muse-spark-1.2-contributor',
] as const

export function isLegacyOpenCodeGoResponsesRoute(
  provider: ProviderConfig,
  providerModel: string,
): boolean {
  if (provider.type !== 'openai-compatible' || provider.apis !== undefined ||
      !(OPENCODE_GO_RESPONSES_MODELS as readonly string[]).includes(providerModel)) return false
  const url = new URL(provider.baseURL)
  if (url.username || url.password || url.search || url.hash) return false
  const base = url.href.replace(/\/+$/, '')
  return base === OPENCODE_GO_LEGACY_BASE_URL || base === `${OPENCODE_GO_LEGACY_BASE_URL}/responses`
}

const OPENAI_API_MODELS = [
  'gpt-5.5',
  'gpt-5.4',
  'gpt-5.4-mini',
  'gpt-5.4-nano',
  'gpt-5.2-chat-latest',
  'gpt-5.2',
  'gpt-5.2-codex',
  'gpt-5.1',
  'gpt-5.1-codex',
  'gpt-5.1-codex-mini',
  'gpt-4.1',
  'gpt-4.1-mini',
] as const

export const OPENBUFF_PROVIDER_PRESETS = {
  'opencode-go': {
    id: 'opencode-go',
    label: 'OpenCode Go',
    description:
      'OpenCode Go subscription with Chat Completions, Responses and Anthropic Messages; older key setups can use opencode-go-legacy.',
    envHelp: 'export OPENCODE_API_KEY="your_opencode_console_key"',
    config: {
      defaultModel: 'opencode-go/kimi-k3',
      modes: {
        default: 'opencode-go/kimi-k3',
        plan: 'opencode-go/glm-5.3',
      },
      providers: {
        'opencode-go': {
          type: 'openai-compatible',
          baseURL: OPENCODE_GO_OPENAI_BASE_URL,
          apiKeyEnv: 'OPENCODE_API_KEY',
          apis: ['chat-completions', 'responses'],
          defaultApi: 'chat-completions',
          models: [...OPENCODE_GO_MODELS],
        },
        'opencode-go-anthropic': {
          type: 'anthropic-compatible',
          baseURL: OPENCODE_GO_ANTHROPIC_BASE_URL,
          apiKeyEnv: 'OPENCODE_API_KEY',
          models: [...OPENCODE_GO_MODELS],
        },
      },
    },
  },
  'opencode-go-legacy': {
    id: 'opencode-go-legacy',
    label: 'OpenCode Go (legacy endpoint)',
    description: 'Compatibility preset for existing /zen/go/v1 connectors and OPENCODE_GO_API_KEY.',
    envHelp: 'export OPENCODE_GO_API_KEY="your_opencode_go_key"',
    config: {
      defaultModel: 'opencode-go-legacy/kimi-k2.6',
      modes: {
        default: 'opencode-go-legacy/kimi-k2.6',
        plan: 'opencode-go-legacy/glm-5.1',
      },
      providers: {
        'opencode-go-legacy': {
          type: 'openai-compatible',
          baseURL: OPENCODE_GO_LEGACY_BASE_URL,
          apiKeyEnv: 'OPENCODE_GO_API_KEY',
          supportsStructuredOutputs: false,
          compatibility: {
            stripCacheControl: true,
            stringifyTextContent: true,
            supportsTools: true,
            supportsRequiredToolChoice: true,
            supportsStopSequences: false,
            stripProviderMetadata: true,
          },
          models: [...OPENCODE_GO_CHAT_MODELS, ...OPENCODE_GO_RESPONSES_MODELS],
        },
        'opencode-go-legacy-anthropic': {
          type: 'anthropic-compatible',
          baseURL: OPENCODE_GO_LEGACY_BASE_URL,
          apiKeyEnv: 'OPENCODE_GO_API_KEY',
          compatibility: {
            stripCacheControl: false,
            stringifyTextContent: false,
            supportsTools: true,
            supportsRequiredToolChoice: true,
            supportsStopSequences: true,
            stripProviderMetadata: false,
          },
          models: [...OPENCODE_GO_ANTHROPIC_MODELS],
        },
      },
    },
  },
  'opencode-console': {
    id: 'opencode-console',
    label: 'OpenCode Console (pay-as-you-go)',
    description: 'Metered OpenCode Console inference. Requires a Console workspace with credits; not part of the Go subscription route.',
    envHelp: 'export OPENCODE_API_KEY="your_opencode_console_key"',
    config: {
      defaultModel: 'opencode-console/kimi-k3',
      providers: {
        'opencode-console': {
          type: 'openai-compatible',
          baseURL: 'https://opencode.ai/inference/openai/v1',
          apiKeyEnv: 'OPENCODE_API_KEY',
          apis: ['chat-completions', 'responses'],
          defaultApi: 'chat-completions',
          models: ['kimi-k3', 'glm-5.3', 'gpt-5.6-luna', 'gpt-6-luna', 'grok-4.7'],
        },
      },
    },
  },
  openai: {
    id: 'openai',
    label: 'OpenAI API',
    description:
      'OpenAI Platform API with Responses (recommended) and Chat Completions.',
    envHelp: 'export OPENAI_API_KEY="your_openai_api_key"',
    config: {
      defaultModel: 'openai/gpt-5.5',
      modes: {
        default: 'openai/gpt-5.5',
        plan: 'openai/gpt-5.5',
      },
      providers: {
        openai: {
          type: 'openai-compatible',
          baseURL: 'https://api.openai.com/v1',
          apiKeyEnv: 'OPENAI_API_KEY',
          apis: ['chat-completions', 'responses'],
          defaultApi: 'responses',
          supportsStructuredOutputs: true,
          models: [...OPENAI_API_MODELS],
        },
      },
    },
  },
  codex: {
    id: 'codex',
    label: 'Codex / ChatGPT subscription',
    description:
      'ChatGPT subscription OAuth provider. Route any mode or agent to it after /connect.',
    envHelp:
      'Run /connect to authorize your ChatGPT/Codex subscription, then route modes or agents to codex/<model>.',
    config: {
      defaultModel: 'codex/gpt-5.5',
      modes: {
        default: 'codex/gpt-5.5',
        plan: 'codex/gpt-5.5',
      },
      providers: {
        codex: {
          type: 'chatgpt-oauth',
          models: Array.from(
            new Set([
              ...CHATGPT_OAUTH_OPENAI_MODEL_ALLOWLIST.map((model) =>
                model.replace(/^openai\//, ''),
              ),
              'gpt-5.1-codex',
            ]),
          ),
        },
      },
    },
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    description: 'OpenRouter with Claude Sonnet for primary work and planning.',
    envHelp: 'export OPENROUTER_API_KEY="your_openrouter_api_key"',
    config: {
      defaultModel: 'openrouter/anthropic/claude-sonnet-4.5',
      modes: {
        default: 'openrouter/anthropic/claude-sonnet-4.5',
        plan: 'openrouter/anthropic/claude-sonnet-4.5',
      },
      providers: {
        openrouter: {
          type: 'openai-compatible',
          baseURL: 'https://openrouter.ai/api/v1',
          apiKeyEnv: 'OPENROUTER_API_KEY',
          supportsStructuredOutputs: false,
          models: [
            'anthropic/claude-sonnet-4.5',
            'anthropic/claude-opus-4.1',
            'openai/gpt-4.1-mini',
          ],
        },
      },
    },
  },
  ollama: {
    id: 'ollama',
    label: 'Ollama local',
    description:
      'Local Ollama OpenAI-compatible endpoint. Edit model IDs to match what you pulled.',
    envHelp: 'No API key needed for the default localhost Ollama endpoint.',
    config: {
      defaultModel: 'ollama/qwen2.5-coder:32b',
      modes: {
        default: 'ollama/qwen2.5-coder:32b',
        plan: 'ollama/qwen2.5-coder:32b',
      },
      providers: {
        ollama: {
          type: 'openai-compatible',
          baseURL: 'http://localhost:11434/v1',
          supportsStructuredOutputs: false,
          models: ['qwen2.5-coder:32b', 'qwen2.5-coder:7b'],
        },
      },
    },
  },
  glm: {
    id: 'glm',
    label: 'GLM/Z.ai coding plan',
    description:
      'GLM OpenAI-compatible endpoint. Adjust baseURL/model IDs for your coding plan.',
    envHelp: 'export GLM_API_KEY="your_glm_or_zai_api_key"',
    config: {
      defaultModel: 'glm/glm-4.6',
      modes: {
        default: 'glm/glm-4.6',
        plan: 'glm/glm-4.6',
      },
      providers: {
        glm: {
          type: 'openai-compatible',
          baseURL: 'https://open.bigmodel.cn/api/paas/v4',
          apiKeyEnv: 'GLM_API_KEY',
          supportsStructuredOutputs: false,
          models: ['glm-4.6', 'glm-4.5-air'],
        },
      },
    },
  },
  bedrock: {
    id: 'bedrock',
    label: 'AWS Bedrock',
    description:
      'AWS Bedrock OpenAI-compatible endpoint. Update baseURL to your region.',
    envHelp: 'export AWS_BEARER_TOKEN_BEDROCK="your_bedrock_api_key"',
    config: {
      defaultModel: 'bedrock/apac.anthropic.claude-sonnet-4-6',
      modes: {
        default: 'bedrock/apac.anthropic.claude-sonnet-4-6',
        plan: 'bedrock/apac.anthropic.claude-sonnet-4-6',
      },
      providers: {
        bedrock: {
          type: 'openai-compatible',
          baseURL: 'https://bedrock-mantle.ap-northeast-1.api.aws/v1',
          apiKeyEnv: 'AWS_BEARER_TOKEN_BEDROCK',
          supportsStructuredOutputs: false,
          models: [
            'apac.anthropic.claude-opus-4-8',
            'apac.anthropic.claude-sonnet-4-6',
            'apac.anthropic.claude-sonnet-4-5-20250929-v1:0',
            'apac.anthropic.claude-haiku-4-5-20251001-v1:0',
            'apac.anthropic.claude-sonnet-4-20250514-v1:0',
            'us.amazon.nova-premier-v1:0',
            'us.amazon.nova-pro-v1:0',
            'us.meta.llama3-3-70b-instruct-v1:0',
          ],
        },
      },
    },
  },
  freemodel: {
    id: 'freemodel',
    label: 'Free Model',
    description:
      'Free Model endpoints for GPT and Claude-compatible coding models, with gpt-5.5 for coding.',
    envHelp: 'export FREEMODEL_API_KEY="your_freemodel_api_key"',
    config: {
      defaultModel: 'freemodel/gpt-5.5',
      modes: {
        default: 'freemodel/gpt-5.5',
        plan: 'freemodel/gpt-5.5',
      },
      providers: {
        freemodel: {
          type: 'openai-compatible',
          baseURL: 'https://vip-sg.freemodel.dev/v1',
          apiKeyEnv: 'FREEMODEL_API_KEY',
          supportsStructuredOutputs: false,
          models: ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex'],
        },
      },
    },
  },
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic API',
    description:
      'Native Anthropic Messages API. Works with api.anthropic.com or a compatible gateway (set baseURL, e.g. https://cc.freemodel.dev). Enables real prompt caching.',
    envHelp: 'export ANTHROPIC_API_KEY="your_anthropic_api_key"',
    config: {
      defaultModel: 'anthropic/claude-sonnet-4-5',
      modes: {
        default: 'anthropic/claude-sonnet-4-5',
        plan: 'anthropic/claude-sonnet-4-5',
      },
      providers: {
        anthropic: {
          type: 'anthropic-compatible',
          baseURL: 'https://api.anthropic.com',
          apiKeyEnv: 'ANTHROPIC_API_KEY',
          models: [
            'claude-opus-4-5',
            'claude-sonnet-4-5',
            'claude-haiku-4-5',
            'claude-opus-4-1',
            'claude-sonnet-4-0',
          ],
        },
      },
    },
  },
} satisfies Record<string, OpenbuffProviderPreset>

export function createProviderPresetConfig(
  presetId: keyof typeof OPENBUFF_PROVIDER_PRESETS | string,
): ProviderConfigFile {
  const preset =
    OPENBUFF_PROVIDER_PRESETS[
      presetId as keyof typeof OPENBUFF_PROVIDER_PRESETS
    ]
  if (!preset) {
    throw new Error(`Unknown Openbuff provider preset '${presetId}'.`)
  }
  const presetConfig: ProviderConfigFileInput = preset.config
  const defaultModel = presetConfig.defaultModel
  const highReasoningAgents = [
    'repair-editor',
    'architect',
    'product-reviewer',
    'integration-agent',
    'performance-specialist',
    'reliability-reviewer',
    'migration-reviewer',
    'accessibility-reviewer',
    'ux-visual-reviewer',
    'compatibility-reviewer',
    'dependency-reviewer',
    'incident-coordinator',
    'release-manager',
    'docs-architect',
    'evaluator',
  ] as const
  const defaultRoutedAgents = [
    ...highReasoningAgents,
    'dependency-manager',
  ] as const
  const seededAgents = Object.fromEntries(
    defaultRoutedAgents.map((agentId) => [
      agentId,
      presetConfig.agents?.[agentId] ?? defaultModel!,
    ]),
  )
  const seededReasoning = Object.fromEntries(
    highReasoningAgents.map((agentId) => [
      agentId,
      presetConfig.agentReasoningEfforts?.[agentId] ?? 'high',
    ]),
  )
  const config: ProviderConfigFileInput = {
    ...presetConfig,
    ...(defaultModel
      ? {
          agents: {
            ...(presetConfig.agents ?? {}),
            ...seededAgents,
          },
          agentReasoningEfforts: {
            ...(presetConfig.agentReasoningEfforts ?? {}),
            ...seededReasoning,
          },
        }
      : {}),
  }
  const parseResult = providerConfigFileSchema.safeParse(config)
  if (!parseResult.success) {
    throw new Error(
      `Invalid built-in Openbuff provider preset '${presetId}': ${parseResult.error.message}`,
    )
  }
  return parseResult.data
}

export function getProjectProviderConfigPath(cwd = process.cwd()): string {
  return path.join(cwd, PROVIDER_CONFIG_FILE_NAME)
}

export { writeProviderConfigFile } from './provider-config-editor'

export function getMissingProviderEnvVars(
  params: {
    loadedConfig?: LoadedProviderConfig
    env?: NodeJS.ProcessEnv
  } = {},
): string[] {
  const env = params.env ?? getSystemProcessEnv()
  const loadedConfig = params.loadedConfig ?? loadProviderConfigSync({ env })
  const missing = new Set<string>()
  for (const provider of Object.values(loadedConfig.config.providers)) {
    if (
      (provider.type === 'openai-compatible' ||
        provider.type === 'anthropic-compatible') &&
      provider.apiKeyEnv &&
      !env[provider.apiKeyEnv]
    ) {
      missing.add(provider.apiKeyEnv)
    }
  }
  return Array.from(missing).sort()
}

function getRelativeConfigPath(filePath: string): string {
  try {
    return path.relative(process.cwd(), filePath)
  } catch {
    return filePath
  }
}

export function describeLoadedProviderConfig(
  loadedConfig = loadProviderConfigSync(),
): string {
  const lines: string[] = []
  lines.push(
    `Config: ${
      loadedConfig.sourceFilePaths.length
        ? loadedConfig.sourceFilePaths.map(getRelativeConfigPath).join(', ')
        : 'not found'
    }`,
  )
  lines.push(`Default model: ${loadedConfig.config.defaultModel ?? '(none)'}`)
  lines.push(
    `Modes: ${
      Object.entries(loadedConfig.config.modes ?? {})
        .map(([mode, model]) => `${mode}=${model}`)
        .join(', ') || '(none)'
    }`,
  )
  const providers = Object.entries(loadedConfig.config.providers)
  lines.push(`Providers: ${providers.length ? providers.length : '(none)'}`)
  for (const [providerId, provider] of providers) {
    const models = Array.isArray(provider.models)
      ? provider.models.join(', ')
      : Object.entries(provider.models)
          .map(([from, to]) => `${from}->${to}`)
          .join(', ')
    const sourceFile = loadedConfig.sourceFiles?.providers?.[providerId]
    const sourceSuffix = sourceFile
      ? ` (defined in ${getRelativeConfigPath(sourceFile)})`
      : ''
    if (provider.type === 'chatgpt-oauth') {
      lines.push(
        `- ${providerId}: ChatGPT/Codex OAuth | models=${models}${sourceSuffix}`,
      )
    } else {
      const kindSuffix =
        provider.type === 'anthropic-compatible' ? ' [anthropic]' : ''
      lines.push(
        `- ${providerId}: ${provider.baseURL} | env=${provider.apiKeyEnv ?? '(none)'} | models=${models}${kindSuffix}${sourceSuffix}`,
      )
    }
  }
  const missing = getMissingProviderEnvVars({ loadedConfig })
  if (missing.length) {
    lines.push(`Missing env: ${missing.join(', ')}`)
  }
  if (loadedConfig.diagnostics?.length) {
    lines.push('Config errors:')
    for (const diagnostic of loadedConfig.diagnostics) {
      lines.push(
        `- ${getRelativeConfigPath(diagnostic.filePath)}: ${diagnostic.message}`,
      )
    }
  }
  return lines.join('\n')
}
