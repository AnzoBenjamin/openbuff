import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

export type CompatibilityBreakingItem = Readonly<{
  symbol: string
  consumer?: string
  reason: string
}>

export type CompatibilityGuardReport = Readonly<{
  result: VerificationResult
  breakingChanges: readonly CompatibilityBreakingItem[]
  compatibleAdditions: number
  disclosures: readonly string[]
}>

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

function buildCompatResult(input: {
  planId: string
  adapterId: string
  scope: string
  toolchainVersion: string
  manifestHash: string
  outcome: VerificationResult['outcome']
  parserComplete: boolean
  breakingChanges: readonly CompatibilityBreakingItem[]
  compatibleAdditions: number
  disclosures: readonly string[]
  notice: string
}): CompatibilityGuardReport {
  return Object.freeze({
    result: Object.freeze({
      schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
      resultId: `compat-${randomUUID().slice(0, 8)}`,
      planId: input.planId,
      adapterId: input.adapterId,
      adapterVersion: '1.0.0',
      toolchainVersion: input.toolchainVersion,
      projectRoot: '<compatibility-guard>',
      scope: input.scope,
      inputManifestHash: input.manifestHash,
      outcome: input.outcome,
      freshness: 'fresh',
      claimKind: 'check',
      parserComplete: input.parserComplete,
      payload: Object.freeze({
        kind: 'compatibility' as const,
        breakingChanges: input.breakingChanges,
        compatibleAdditions: input.compatibleAdditions,
      }),
      evidenceRefs: Object.freeze([]),
      notice: input.notice,
    }),
    breakingChanges: input.breakingChanges,
    compatibleAdditions: input.compatibleAdditions,
    disclosures: Object.freeze(input.disclosures),
  })
}

// ---------------------------------------------------------------------------
// 1. Standalone dialect-aware JSON Schema compatibility & payload validator
// ---------------------------------------------------------------------------

export type JsonSchemaObject = Readonly<{
  $schema?: string
  $id?: string
  type?: string
  required?: readonly string[]
  properties?: Readonly<Record<string, Readonly<{ type?: string; enum?: readonly unknown[]; minimum?: number; maximum?: number }>>>
  additionalProperties?: boolean
}>

export function validateJsonPayloadAgainstSchema(
  schema: JsonSchemaObject,
  payload: unknown,
): { valid: boolean; errors: readonly string[] } {
  const errors: string[] = []
  if (schema.type === 'object') {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      return { valid: false, errors: ['Payload must be a JSON object.'] }
    }
    const rec = payload as Record<string, unknown>
    for (const req of schema.required ?? []) {
      if (!Object.hasOwn(rec, req) || rec[req] === undefined) {
        errors.push(`Missing required property "${req}".`)
      }
    }
    const props = schema.properties ?? {}
    for (const [key, val] of Object.entries(rec)) {
      const propSchema = props[key]
      if (!propSchema) {
        if (schema.additionalProperties === false) {
          errors.push(`Unexpected additional property "${key}".`)
        }
        continue
      }
      if (propSchema.type === 'string' && typeof val !== 'string') {
        errors.push(`Property "${key}" must be string.`)
      } else if (propSchema.type === 'integer' && (typeof val !== 'number' || !Number.isInteger(val))) {
        errors.push(`Property "${key}" must be integer.`)
      } else if (propSchema.type === 'number' && typeof val !== 'number') {
        errors.push(`Property "${key}" must be number.`)
      } else if (propSchema.type === 'boolean' && typeof val !== 'boolean') {
        errors.push(`Property "${key}" must be boolean.`)
      }
      if (propSchema.enum && !propSchema.enum.includes(val)) {
        errors.push(`Property "${key}" value ${JSON.stringify(val)} is not in enum.`)
      }
      if (typeof val === 'number') {
        if (propSchema.minimum !== undefined && val < propSchema.minimum) {
          errors.push(`Property "${key}" is below minimum ${propSchema.minimum}.`)
        }
        if (propSchema.maximum !== undefined && val > propSchema.maximum) {
          errors.push(`Property "${key}" exceeds maximum ${propSchema.maximum}.`)
        }
      }
    }
  }
  return { valid: errors.length === 0, errors: Object.freeze(errors) }
}

export function checkJsonSchemaCompatibility(input: {
  planId: string
  scope: string
  baseline: JsonSchemaObject
  candidate: JsonSchemaObject
  /** Real baseline payloads that must still validate under candidate when backward compatibility is required. */
  baselinePayloads?: readonly Readonly<{ id: string; payload: unknown }>[]
}): CompatibilityGuardReport {
  const hash = sha256(JSON.stringify({ baseline: input.baseline, candidate: input.candidate }))
  if (!input.baseline.$schema || !input.candidate.$schema) {
    return buildCompatResult({
      planId: input.planId,
      adapterId: 'tv10-json-schema',
      scope: input.scope,
      toolchainVersion: 'json-schema-2020-12',
      manifestHash: hash,
      outcome: 'inconclusive',
      parserComplete: false,
      breakingChanges: [],
      compatibleAdditions: 0,
      disclosures: ['Missing explicit $schema dialect declaration.'],
      notice: 'Missing $schema dialect; cannot claim dialect-aware compatibility.',
    })
  }
  if (input.baseline.$schema !== input.candidate.$schema) {
    return buildCompatResult({
      planId: input.planId,
      adapterId: 'tv10-json-schema',
      scope: input.scope,
      toolchainVersion: 'json-schema-2020-12',
      manifestHash: hash,
      outcome: 'inconclusive',
      parserComplete: false,
      breakingChanges: [],
      compatibleAdditions: 0,
      disclosures: [`Dialect mismatch: ${input.baseline.$schema} vs ${input.candidate.$schema}.`],
      notice: 'Mismatched JSON Schema dialects.',
    })
  }

  const breaking: CompatibilityBreakingItem[] = []
  let additions = 0

  const baseReq = new Set(input.baseline.required ?? [])
  const candReq = new Set(input.candidate.required ?? [])
  for (const r of candReq) {
    if (!baseReq.has(r)) {
      breaking.push({ symbol: r, reason: `Newly required property "${r}" breaks legacy producers.` })
    }
  }

  const baseProps = input.baseline.properties ?? {}
  const candProps = input.candidate.properties ?? {}
  for (const [k, bProp] of Object.entries(baseProps)) {
    const cProp = candProps[k]
    if (!cProp) {
      breaking.push({ symbol: k, reason: `Property "${k}" was removed.` })
    } else if (bProp.type && cProp.type && bProp.type !== cProp.type) {
      breaking.push({ symbol: k, reason: `Property "${k}" type changed from ${bProp.type} to ${cProp.type}.` })
    }
  }
  for (const k of Object.keys(candProps)) {
    if (!Object.hasOwn(baseProps, k) && !candReq.has(k)) {
      additions++
    }
  }

  for (const sample of input.baselinePayloads ?? []) {
    const check = validateJsonPayloadAgainstSchema(input.candidate, sample.payload)
    if (!check.valid) {
      breaking.push({
        symbol: `payload:${sample.id}`,
        consumer: sample.id,
        reason: `Baseline payload "${sample.id}" rejected by candidate schema: ${check.errors.join('; ')}`,
      })
    }
  }

  return buildCompatResult({
    planId: input.planId,
    adapterId: 'tv10-json-schema',
    scope: input.scope,
    toolchainVersion: input.baseline.$schema,
    manifestHash: hash,
    outcome: breaking.length > 0 ? 'fail' : 'pass',
    parserComplete: true,
    breakingChanges: Object.freeze(breaking),
    compatibleAdditions: additions,
    disclosures: [`Validated ${(input.baselinePayloads ?? []).length} real baseline payload(s).`],
    notice:
      breaking.length > 0
        ? `Found ${breaking.length} JSON Schema breaking change(s).`
        : `JSON Schema compatible (${additions} optional addition(s)).`,
  })
}

// ---------------------------------------------------------------------------
// 2. OpenAPI 3.x breaking-change guard
// ---------------------------------------------------------------------------

export type OpenApiOperationSpec = Readonly<{
  requiredParams?: readonly string[]
  responseFields?: readonly string[]
}>

export type OpenApiDocument = Readonly<{
  openapi: string
  paths: Readonly<Record<string, Readonly<Record<string, OpenApiOperationSpec>>>>
}>

export function checkOpenApiCompatibility(input: {
  planId: string
  scope: string
  baseline: OpenApiDocument
  candidate: OpenApiDocument
}): CompatibilityGuardReport {
  const hash = sha256(JSON.stringify({ baseline: input.baseline, candidate: input.candidate }))
  if (!input.baseline.openapi?.startsWith('3.') || !input.candidate.openapi?.startsWith('3.')) {
    return buildCompatResult({
      planId: input.planId,
      adapterId: 'tv10-openapi',
      scope: input.scope,
      toolchainVersion: 'openapi-3.x',
      manifestHash: hash,
      outcome: 'inconclusive',
      parserComplete: false,
      breakingChanges: [],
      compatibleAdditions: 0,
      disclosures: ['Requires OpenAPI 3.x documents on both revisions.'],
      notice: 'Unsupported or missing OpenAPI 3.x header.',
    })
  }

  const breaking: CompatibilityBreakingItem[] = []
  let additions = 0

  for (const [route, methods] of Object.entries(input.baseline.paths)) {
    const candMethods = input.candidate.paths[route]
    if (!candMethods) {
      breaking.push({ symbol: route, reason: `Endpoint path "${route}" was removed.` })
      continue
    }
    for (const [method, baseOp] of Object.entries(methods)) {
      const candOp = candMethods[method]
      if (!candOp) {
        breaking.push({ symbol: `${method.toUpperCase()} ${route}`, reason: `HTTP method "${method}" removed.` })
        continue
      }
      const baseReq = new Set(baseOp.requiredParams ?? [])
      for (const req of candOp.requiredParams ?? []) {
        if (!baseReq.has(req)) {
          breaking.push({
            symbol: `${method.toUpperCase()} ${route}:${req}`,
            reason: `Newly required request parameter "${req}".`,
          })
        }
      }
      const candResp = new Set(candOp.responseFields ?? [])
      for (const field of baseOp.responseFields ?? []) {
        if (!candResp.has(field)) {
          breaking.push({
            symbol: `${method.toUpperCase()} ${route}:response.${field}`,
            reason: `Response field "${field}" was removed.`,
          })
        }
      }
    }
  }

  for (const [route, methods] of Object.entries(input.candidate.paths)) {
    const baseMethods = input.baseline.paths[route]
    for (const method of Object.keys(methods)) {
      if (!baseMethods || !Object.hasOwn(baseMethods, method)) additions++
    }
  }

  return buildCompatResult({
    planId: input.planId,
    adapterId: 'tv10-openapi',
    scope: input.scope,
    toolchainVersion: `openapi ${input.candidate.openapi}`,
    manifestHash: hash,
    outcome: breaking.length > 0 ? 'fail' : 'pass',
    parserComplete: true,
    breakingChanges: Object.freeze(breaking),
    compatibleAdditions: additions,
    disclosures: ['Static OpenAPI 3.x structural comparison.'],
    notice:
      breaking.length > 0
        ? `Detected ${breaking.length} OpenAPI breaking change(s).`
        : `OpenAPI 3.x compatible (${additions} new endpoint/method addition(s)).`,
  })
}

// ---------------------------------------------------------------------------
// 3. GraphQL schema + known-operation corpus guard
// ---------------------------------------------------------------------------

export type GraphQlSchemaSlice = Readonly<{
  /** TypeName -> FieldName -> ReturnTypeSignature */
  types: Readonly<Record<string, Readonly<Record<string, string>>>>
}>

export type GraphQlKnownOperation = Readonly<{
  operationName: string
  /** Referenced pairs of TypeName.fieldName */
  usedFields: readonly string[]
}>

export function checkGraphQlCompatibility(input: {
  planId: string
  scope: string
  baseline: GraphQlSchemaSlice
  candidate: GraphQlSchemaSlice
  knownOperations: readonly GraphQlKnownOperation[]
  operationCorpusComplete?: boolean
}): CompatibilityGuardReport {
  const hash = sha256(JSON.stringify(input))
  const breaking: CompatibilityBreakingItem[] = []
  let additions = 0

  for (const [typeName, fields] of Object.entries(input.baseline.types)) {
    const candFields = input.candidate.types[typeName]
    if (!candFields) {
      breaking.push({ symbol: typeName, reason: `GraphQL type "${typeName}" was removed.` })
      continue
    }
    for (const [field, sig] of Object.entries(fields)) {
      const candSig = candFields[field]
      if (candSig === undefined) {
        breaking.push({ symbol: `${typeName}.${field}`, reason: `Field "${typeName}.${field}" was removed.` })
      } else if (candSig !== sig) {
        breaking.push({
          symbol: `${typeName}.${field}`,
          reason: `Field "${typeName}.${field}" signature changed from "${sig}" to "${candSig}".`,
        })
      }
    }
  }
  for (const [typeName, fields] of Object.entries(input.candidate.types)) {
    const baseFields = input.baseline.types[typeName] ?? {}
    for (const field of Object.keys(fields)) {
      if (!Object.hasOwn(baseFields, field)) additions++
    }
  }

  // Check registered known operations against candidate schema
  for (const op of input.knownOperations) {
    for (const ref of op.usedFields) {
      const [typeName, fieldName] = ref.split('.')
      if (!typeName || !fieldName || input.candidate.types[typeName]?.[fieldName] === undefined) {
        breaking.push({
          symbol: ref,
          consumer: op.operationName,
          reason: `Known GraphQL operation "${op.operationName}" references removed field "${ref}".`,
        })
      }
    }
  }

  const disclosures: string[] = []
  if (!input.operationCorpusComplete) {
    disclosures.push(
      'Operation corpus is partial; passing checks apply only to the declared knownOperations.',
    )
  }

  return buildCompatResult({
    planId: input.planId,
    adapterId: 'tv10-graphql',
    scope: input.scope,
    toolchainVersion: 'graphql-compat-1.0',
    manifestHash: hash,
    outcome: breaking.length > 0 ? 'fail' : 'pass',
    parserComplete: true,
    breakingChanges: Object.freeze(breaking),
    compatibleAdditions: additions,
    disclosures,
    notice:
      breaking.length > 0
        ? `Detected ${breaking.length} GraphQL schema/operation break(s).`
        : `GraphQL schema compatible for ${input.knownOperations.length} known operation(s).`,
  })
}

// ---------------------------------------------------------------------------
// 4. Protobuf / Buf wire compatibility & WIT component-model interface guard
// ---------------------------------------------------------------------------

export type ProtoMessageField = Readonly<{
  number: number
  name: string
  type: string
}>

export type ProtoSchemaSlice = Readonly<{
  packageName: string
  messages: Readonly<Record<string, readonly ProtoMessageField[]>>
}>

export function checkProtobufCompatibility(input: {
  planId: string
  scope: string
  mode: 'WIRE' | 'FILE' | 'PACKAGE'
  baseline: ProtoSchemaSlice
  candidate: ProtoSchemaSlice
}): CompatibilityGuardReport {
  const hash = sha256(JSON.stringify(input))
  const breaking: CompatibilityBreakingItem[] = []
  let additions = 0

  if (input.mode === 'PACKAGE' && input.baseline.packageName !== input.candidate.packageName) {
    breaking.push({
      symbol: input.baseline.packageName,
      reason: `Proto package renamed from "${input.baseline.packageName}" to "${input.candidate.packageName}".`,
    })
  }

  for (const [msg, baseFields] of Object.entries(input.baseline.messages)) {
    const candFields = input.candidate.messages[msg]
    if (!candFields) {
      breaking.push({ symbol: msg, reason: `Protobuf message "${msg}" was deleted.` })
      continue
    }
    const candByNum = new Map(candFields.map((f) => [f.number, f]))
    for (const bf of baseFields) {
      const cf = candByNum.get(bf.number)
      if (!cf) {
        breaking.push({
          symbol: `${msg}#${bf.number}`,
          reason: `Field "${bf.name}" (#${bf.number}) was deleted without reservation.`,
        })
      } else if (cf.type !== bf.type) {
        breaking.push({
          symbol: `${msg}#${bf.number}`,
          reason: `Wire-incompatible type change on #${bf.number}: ${bf.type} -> ${cf.type}.`,
        })
      } else if (input.mode !== 'WIRE' && cf.name !== bf.name) {
        breaking.push({
          symbol: `${msg}.${bf.name}`,
          reason: `Field #${bf.number} renamed from "${bf.name}" to "${cf.name}" under ${input.mode} mode.`,
        })
      }
    }
    const baseNums = new Set(baseFields.map((f) => f.number))
    for (const cf of candFields) {
      if (!baseNums.has(cf.number)) additions++
    }
  }

  return buildCompatResult({
    planId: input.planId,
    adapterId: 'tv10-protobuf-buf',
    scope: input.scope,
    toolchainVersion: `proto-compat-${input.mode}`,
    manifestHash: hash,
    outcome: breaking.length > 0 ? 'fail' : 'pass',
    parserComplete: true,
    breakingChanges: Object.freeze(breaking),
    compatibleAdditions: additions,
    disclosures: [`Evaluated under explicit Protobuf ${input.mode} compatibility mode.`],
    notice:
      breaking.length > 0
        ? `Detected ${breaking.length} Protobuf ${input.mode} breaking change(s).`
        : `Protobuf ${input.mode} compatible (${additions} field addition(s)).`,
  })
}

export type WitInterfaceSlice = Readonly<{
  world: string
  exports: Readonly<Record<string, string>> // funcName -> wit signature
}>

export function checkWitComponentCompatibility(input: {
  planId: string
  scope: string
  baseline: WitInterfaceSlice
  candidate: WitInterfaceSlice
}): CompatibilityGuardReport {
  const hash = sha256(JSON.stringify(input))
  const breaking: CompatibilityBreakingItem[] = []
  let additions = 0

  if (input.baseline.world !== input.candidate.world) {
    breaking.push({
      symbol: input.baseline.world,
      reason: `WIT world changed from "${input.baseline.world}" to "${input.candidate.world}".`,
    })
  }
  for (const [fn, sig] of Object.entries(input.baseline.exports)) {
    const cSig = input.candidate.exports[fn]
    if (cSig === undefined) {
      breaking.push({ symbol: fn, reason: `WIT exported function "${fn}" was removed.` })
    } else if (cSig !== sig) {
      breaking.push({ symbol: fn, reason: `WIT signature for "${fn}" changed from "${sig}" to "${cSig}".` })
    }
  }
  for (const fn of Object.keys(input.candidate.exports)) {
    if (!Object.hasOwn(input.baseline.exports, fn)) additions++
  }

  return buildCompatResult({
    planId: input.planId,
    adapterId: 'tv10-wit-component',
    scope: input.scope,
    toolchainVersion: 'wit-component-1.0',
    manifestHash: hash,
    outcome: breaking.length > 0 ? 'fail' : 'pass',
    parserComplete: true,
    breakingChanges: Object.freeze(breaking),
    compatibleAdditions: additions,
    disclosures: ['WIT world & exported signature comparison.'],
    notice:
      breaking.length > 0
        ? `Detected ${breaking.length} WIT interface break(s).`
        : `WIT world "${input.candidate.world}" compatible (${additions} addition(s)).`,
  })
}

/**
 * Probe optional external compatibility tools (`buf`, `oasdiff`, `abidiff`, `wasm-tools`).
 * Never auto-installs; reports explicit `unavailable` when absent.
 */
export function checkCompatibilityToolAvailability(
  tool: 'buf' | 'oasdiff' | 'abidiff' | 'wasm-tools',
): { available: true; version: string } | { available: false; reason: string } {
  try {
    const out = execFileSync(tool, ['--version'], {
      encoding: 'utf8',
      timeout: 3_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { available: true, version: out.trim().split(/\r?\n/)[0] ?? tool }
  } catch {
    return {
      available: false,
      reason: `External compatibility tool "${tool}" is not installed on this host.`,
    }
  }
}
