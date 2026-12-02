import z from 'zod/v4'

import {
  endsAgentStepParam,
  endToolTag,
  startToolTag,
  toolNameParam,
} from '../constants'

import { areEditBlocksEnabled, parseEditBlocks } from './edit-blocks'
import { FILESYSTEM_RESULT_MAX_CAPABILITIES } from '../results/filesystem'
import { decodeReadCapabilityToken } from '../../util/content-hash'

import type { JSONValue } from '../../types/json'
import type { ToolResultOutput } from '../../types/messages/content-part'

/**
 * Coerces a value into an array if it isn't one already.
 * Handles common LLM mistakes:
 * - Single object/string passed instead of an array → wraps in array
 * - Stringified JSON array passed as a string → parses it
 * - Already an array → passes through
 * - null/undefined → passes through (let Zod handle it)
 */
export function coerceToArray(val: unknown): unknown {
  if (Array.isArray(val)) {
    // Recover comma-split fragment arrays (transports that tokenize a
    // stringified JSON array on every comma). Returns the array unchanged
    // for legitimate string arrays and arrays of objects.
    return repairCommaSplitFragments(val)
  }
  if (typeof val === 'string') {
    const parsed = parseJsonBounded(val)
    if (Array.isArray(parsed)) return parsed
  }
  if (val != null) return [val]
  return val
}

/**
 * Coerces a stringified JSON object into an object.
 * This is intentionally narrow so malformed values still fail validation.
 */
export function coerceToObject(val: unknown): unknown {
  if (typeof val !== 'string') {
    return val
  }

  const parsed = parseJsonBounded(val)
  if (parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed
  }

  return val
}

// Transport payloads are bounded by the model's per-response output budget, so
// the recovery/repair scan bound tracks the largest realistic tool-call
// payload (1 MiB) instead of the legacy 256KB cap that left oversized
// truncated edits unrecoverable. Truncation classification keeps its own
// wider MAX_TRUNCATION_DETECT_LENGTH band (defined below) so an oversized
// cut is still honestly classified even when it cannot be recovered. All
// scans under these bounds are linear; recovery parse attempts are
// additionally candidate-capped for oversized payloads to keep worst-case CPU
// bounded.
/**
 * Recovery/repair bound (1 MiB) for JSON-shaped tool-call payloads. Exported so
 * the agent runtime's stream parser caps truncated-tool-call salvage at the
 * same bound instead of hardcoding a copy of the number that drifts.
 */
export const MAX_REPAIRABLE_JSON_LENGTH = 1_048_576
/**
 * Legacy classification bound. Payloads at or under this size keep the
 * original try-every-candidate recovery behavior; larger payloads cap the
 * parse attempts at the latest MAX_TRUNCATION_RECOVERY_CANDIDATES container
 * closers (latest-first is the highest-probability recovery boundary).
 */
const LEGACY_MAX_REPAIRABLE_JSON_LENGTH = 256_000
const MAX_TRUNCATION_RECOVERY_CANDIDATES = 64

/**
 * Repairs redundant or trailing JSON separators outside quoted strings. Only
 * complete, bounded object/array payloads are eligible; callers still parse
 * the result and validate it against the destination schema.
 */
export function repairMalformedJsonSeparators(
  input: string,
): string | undefined {
  const trimmed = input.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_TRUNCATION_SCAN_LENGTH ||
    !(
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    )
  ) {
    return undefined
  }

  let output = ''
  let inString = false
  let escaped = false
  let repaired = false
  for (let index = 0; index < input.length; index++) {
    const char = input[index]
    if (inString) {
      output += char
      if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === '"') {
        inString = false
      }
      continue
    }
    if (char === '"') {
      inString = true
      output += char
      continue
    }
    if (char === ',') {
      let next = index + 1
      while (next < input.length && /\s/.test(input[next])) next++
      if (input[next] === ',' || input[next] === '}' || input[next] === ']') {
        repaired = true
        continue
      }
    }
    output += char
  }
  return repaired ? output : undefined
}

/** Machine-readable code for arguments cut in transport; distinct from malformed. */
export const PAYLOAD_TRUNCATED_ERROR_CODE = 'payload_truncated' as const

/**
 * Recovery/repair bound (1 MiB): the byte ceiling under which
 * tryRecoverTruncatedToolArguments and repairMalformedJsonSeparators
 * operate. Exported so the agent runtime's truncation errors can cite the
 * exact bound instead of hardcoding a copy that drifts.
 */
export const MAX_TRUNCATION_RECOVERY_BYTES = MAX_REPAIRABLE_JSON_LENGTH

/**
 * Detection-only ceiling (8 MiB). detectTransportTruncation is a single
 * linear scan that runs ONLY on the JSON-parse error path (never after a
 * successful parse), so it can afford a wider band than recovery. Without
 * it, a >1 MiB payload cut mid-structure came back unclassified and the
 * executor reported a plain 'expected object, received string' with no
 * payload_truncated code — the model could not tell a transport cut from
 * malformed input. The O(n) scan runs on the error path only, which is
 * the accepted cost; recovery stays at MAX_TRUNCATION_RECOVERY_BYTES
 * because each candidate prefix re-parses.
 */
const MAX_TRUNCATION_DETECT_LENGTH = 8 * MAX_REPAIRABLE_JSON_LENGTH

/** Structural scan state for classification + boundary recovery (bounds CPU). */
const MAX_TRUNCATION_SCAN_LENGTH = MAX_TRUNCATION_RECOVERY_BYTES

type TruncationScanState = {
  depth: number
  inString: boolean
  escapedData: boolean
}

/**
 * Single pass over the raw argument string tracking string/escape/brace
 * depth. maxScanLength is required (no default) so every call site states
 * its own bound — detection passes the wider MAX_TRUNCATION_DETECT_LENGTH
 * ceiling, recovery passes MAX_TRUNCATION_RECOVERY_BYTES — and the two
 * bounds cannot silently drift together.
 */
function scanTruncationState(
  input: string,
  maxScanLength: number,
): TruncationScanState | undefined {
  if (
    typeof input !== 'string' ||
    input.length === 0 ||
    input.length > maxScanLength
  ) {
    return undefined
  }
  let depth = 0
  let inString = false
  let escapedData = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (inString) {
      if (escapedData) escapedData = false
      else if (ch === '\\') escapedData = true
      else if (ch === '"') inString = false
    } else {
      if (ch === '"') inString = true
      else if (ch === '{' || ch === '[') depth++
      else if (ch === '}' || ch === ']') depth--
      if (depth < 0) return undefined
    }
  }
  return { depth, inString, escapedData }
}

/** True only for transport-truncation signatures, never for complete payloads. */
export function detectTransportTruncation(
  input: string,
  parseError?: string,
): boolean {
  if (typeof input !== 'string') return false
  const state = scanTruncationState(input, MAX_TRUNCATION_DETECT_LENGTH)
  if (!state) return false
  // A balanced, fully-closed, no-dangling-string payload is never truncated,
  // regardless of what a fallback parse error claimed (malformed stays malformed).
  const balancedClosed =
    state.depth === 0 && !state.inString && !state.escapedData
  if (balancedClosed) return false
  if (
    parseError !== undefined &&
    /unexpected end of json input/i.test(parseError)
  ) {
    return true
  }
  return state.inString || state.depth > 0 || state.escapedData
}

/**
 * Attempts to recover a transport-truncated tool-call argument object ONLY when
 * the cut dropped nothing but container closers. The sole eligible cut boundary
 * is a position whose last non-whitespace character is `}` or `]` — i.e. the
 * prefix ends at a fully closed container whose every member was completely
 * written. Candidates are scanned latest-to-earliest; each prefix is closed with
 * balanced closers and accepted only when JSON.parse yields a non-empty plain
 * object. A payload cut mid-string or mid-member is NEVER recovered: no trailing
 * comma is trimmed and no partially-written key or value is completed, so a
 * guessed/truncated value can never be applied as an edit. Returns undefined
 * when no clean container-close boundary recovers a complete object.
 */
export function tryRecoverTruncatedToolArguments(
  rawInput: string,
): Record<string, unknown> | undefined {
  const state = scanTruncationState(rawInput, MAX_TRUNCATION_RECOVERY_BYTES)
  if (!state || (state.depth === 0 && !state.inString && !state.escapedData)) {
    // Non-strings, empty/oversized inputs, mismatched closers, and complete
    // balanced payloads are never truncation-recovery candidates.
    return undefined
  }
  // M3-T2 (memory fixed 2026-10-28c, reviewer finding
  // truncation-candidate-stack-memory): ONE forward pass over the raw input
  // records every out-of-string `}`/`]` position together with the residual
  // open-container stack at that point, as a PERSISTENT linked stack — every
  // push allocates one node that shares all older nodes (structural sharing),
  // and each candidate records only { pos, node }. Recording is therefore
  // O(1) memory per closer and O(input) overall, and the scan stays one
  // linear pass in time. The earlier array form (openStack: [...openStack]
  // per closer) was O(closers x depth) MEMORY: a <=1 MiB bracket-flood
  // payload (~500k '[' then ~260k ']') passes scanTruncationState as
  // unbalanced, reaches recovery, and allocated ~10^11 array slots —
  // OOM-killing the process. Candidate strings stay byte-identical to that
  // array form: the node→parent walk yields the same top-to-bottom closer
  // sequence the array iteration produced.
  type OpenStackNode = { ch: '{' | '['; parent: OpenStackNode | undefined }
  type CandidateSnapshot = { pos: number; node: OpenStackNode | undefined }
  // The stack ops route through function signatures on purpose: a direct
  // `stackHead = stackHead?.parent` inside the loop hits TS's loop-carried
  // narrowing quirk (the self-referential assignment degenerates the
  // variable's narrowed type to `never`, TS2339 on `.parent`), while the
  // parameter/return types keep the declared union in force.
  const pushOpenNode = (
    ch: '{' | '[',
    parent: OpenStackNode | undefined,
  ): OpenStackNode => ({ ch, parent })
  const popOpenNode = (
    node: OpenStackNode | undefined,
  ): OpenStackNode | undefined => (node === undefined ? undefined : node.parent)
  const candidates: CandidateSnapshot[] = []
  let stackHead: OpenStackNode | undefined = undefined
  let inString = false
  let escapedData = false
  for (let i = 0; i < rawInput.length; i++) {
    const c = rawInput[i]
    if (inString) {
      if (escapedData) escapedData = false
      else if (c === '\\') escapedData = true
      else if (c === '"') inString = false
    } else if (c === '"') {
      inString = true
    } else if (c === '{' || c === '[') {
      stackHead = pushOpenNode(c, stackHead)
    } else if (c === '}' || c === ']') {
      // The candidate prefix ends AT this closer (inclusive), so the residual
      // stack is the one AFTER this closer is consumed. scanTruncationState
      // already refused depth < 0, so every closer has a matching opener; the
      // parent walk never mutates shared nodes.
      stackHead = popOpenNode(stackHead)
      candidates.push({ pos: i, node: stackHead })
    }
  }
  // Try candidates from LATEST to EARLIEST: append balanced closers for the
  // residual opens and let JSON.parse be the final gate. Same acceptance
  // semantics as before: the recovered object must be a plain non-empty
  // object. Oversized payloads cap the parse attempts at the latest N
  // closers so per-candidate O(n) parses cannot accumulate into O(n²); the
  // per-candidate closer walk is O(depth) but only ever runs for TRIED
  // candidates, and the suffix is assembled once via array+join (never
  // re-roped per character).
  const candidateBudget =
    rawInput.length > LEGACY_MAX_REPAIRABLE_JSON_LENGTH
      ? MAX_TRUNCATION_RECOVERY_CANDIDATES
      : candidates.length
  for (
    let k = candidates.length - 1;
    k >= Math.max(0, candidates.length - candidateBudget);
    k--
  ) {
    const snapshot = candidates[k]
    const closers: string[] = []
    for (let node = snapshot.node; node !== undefined; node = node.parent) {
      closers.push(node.ch === '{' ? '}' : ']')
    }
    const candidate =
      closers.length > 0
        ? rawInput.slice(0, snapshot.pos + 1) + closers.join('')
        : rawInput.slice(0, snapshot.pos + 1)
    try {
      const recovered = JSON.parse(candidate)
      if (
        recovered !== null &&
        typeof recovered === 'object' &&
        !Array.isArray(recovered) &&
        Object.keys(recovered).length > 0
      ) {
        return recovered
      }
    } catch {
      continue
    }
  }
  return undefined
}

/**
 * Summarizes a recovered truncation candidate (from
 * tryRecoverTruncatedToolArguments) as bounded evidence for the truncation
 * error path: its serialized byte count plus a capped structural preview.
 * Returns undefined when there is no recovery to describe. The summary is
 * metadata only — the recovered object itself must NEVER be substituted for
 * the tool-call input; it may only ever appear inside an error message.
 *
 * SECURITY: the preview is deliberately structural, not a raw substring of the
 * serialized object. A raw `JSON.stringify(recovered).slice(0, N)` could carry
 * secret content verbatim (an edit payload's path/oldString/newString) into a
 * logged, model-visible error. This preview reports only top-level key names
 * and edit path fields — never string contents — so no payload secret survives
 * into the preview regardless of what the truncated payload carried.
 */
export function describeTruncationRecovery(
  recovered: Record<string, unknown> | undefined,
): { recoveredBytes: number; recoveredPreview: string } | undefined {
  if (recovered === undefined) {
    return undefined
  }
  const serialized = JSON.stringify(recovered)
  return {
    recoveredBytes: serialized.length,
    recoveredPreview: structuralRecoveryPreview(recovered),
  }
}

/**
 * Builds a secret-free structural preview of a recovered truncation candidate.
 * Reports only the top-level key names and, for an `edits` array, each edit's
 * type and path. String values (oldString/newString/content) are never
 * included, so the preview cannot leak payload secrets into an error message.
 */
function structuralRecoveryPreview(recovered: Record<string, unknown>): string {
  const keys = Object.keys(recovered)
  const parts: string[] = [`keys: [${keys.join(', ')}]`]
  const edits = recovered.edits
  if (Array.isArray(edits)) {
    const editSummaries = edits.map((edit) => {
      if (edit === null || typeof edit !== 'object' || Array.isArray(edit)) {
        return '(non-object edit)'
      }
      const record = edit as Record<string, unknown>
      const type = typeof record.type === 'string' ? record.type : 'unknown'
      const path = typeof record.path === 'string' ? record.path : '<no path>'
      return `${type} ${path}`
    })
    parts.push(`edits: [${editSummaries.join('; ')}]`)
  }
  const preview = `{ ${parts.join('; ')} }`
  return preview.slice(0, 200)
}

/** Parse one JSON encoding, applying only the bounded separator repair. */
export function parseJsonStringWithRepair(input: string): unknown {
  try {
    return JSON.parse(input)
  } catch (error) {
    const repaired = repairMalformedJsonSeparators(input)
    if (repaired !== undefined) {
      try {
        return JSON.parse(repaired)
      } catch {
        // Preserve the original parse error when repair cannot produce JSON.
      }
    }
    throw error
  }
}

export function parseJsonBounded(value: unknown, maxDepth = 3): unknown {
  let parsed = value
  for (let depth = 0; depth < maxDepth && typeof parsed === 'string'; depth++) {
    try {
      parsed = parseJsonStringWithRepair(parsed)
    } catch {
      return parsed
    }
  }
  return parsed
}

/**
 * Repairs a comma-split fragment array: some transports tokenize a
 * stringified JSON array on every comma, producing an array of string
 * fragments that individually cannot parse as objects. Without this
 * recovery, Zod emits one "expected object, received string" error per
 * fragment — potentially 100+ — drowning out the actionable hint.
 *
 * Returns the recovered array when the rejoined fragments parse back into
 * an array. When the rejoined fragments are one truncated container (no
 * fragment parses as a standalone object), returns the joined string so Zod
 * emits a single field-level error. Otherwise returns the original value
 * unchanged so legitimate string arrays keep their array type — including
 * arrays of bracket-prefixed labels such as ['[draft]', '[final]'].
 */
function repairCommaSplitFragments(value: unknown): unknown {
  if (
    !Array.isArray(value) ||
    value.length <= 1 ||
    !value.every((entry) => typeof entry === 'string')
  ) {
    return value
  }

  // Fail fast on implausibly large fragment arrays — these are almost
  // certainly genuinely malformed payloads, not comma-split transport
  // artifacts. Zod will emit per-element errors for them.
  if (value.length > MAX_FRAGMENT_COUNT) {
    return value
  }

  const rejoined = value.join(',')
  if (rejoined.length > MAX_REJOINED_LENGTH) {
    return value
  }
  const reparsed = parseJsonBounded(rejoined)
  if (Array.isArray(reparsed)) {
    return reparsed
  }

  // Only collapse to a single string when the rejoined fragments carry the
  // genuine comma-split signature: a single JSON array/object cut off before
  // its closers. Legitimate string arrays like ['file1.ts', 'file2.ts']
  // rejoin to a balanced non-JSON string, and so do bracket-prefixed label
  // arrays like ['[draft]', '[final]'] — those keep their original array type
  // instead of being narrowed to a string and failing array validation.
  const firstChar = rejoined.trim()[0]
  if (firstChar !== '[' && firstChar !== '{') {
    return value
  }
  if (!detectTransportTruncation(rejoined)) {
    return value
  }

  // A fragment that parses as a standalone object means these are
  // individually serialized entries (repaired per entry by the caller), not
  // fragments of one truncated container.
  const hasStandaloneObject = value.some((entry) => {
    const parsed = parseJsonBounded(entry)
    return (
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    )
  })
  if (hasStandaloneObject) {
    return value
  }

  // The rejoined fragments are one unrecoverable truncated container. Return
  // the joined string so Zod emits a single field-level error rather than one
  // per-element error.
  return rejoined
}

/**
 * Upper bounds for repairCommaSplitFragments. Beyond these ceilings the input
 * is almost certainly a genuinely malformed payload rather than a comma-split
 * transport artifact, so we fail fast and let Zod emit per-element errors
 * instead of doing unbounded CPU work rejoining and re-parsing every fragment.
 */
const MAX_FRAGMENT_COUNT = 256
const MAX_REJOINED_LENGTH = 65_536

/**
 * Known array-shaped spawn_agents params fields whose stringified-array values
 * should be decoded back into real arrays. Module-scoped (alongside
 * REPLACEMENT_PLACEHOLDER_KEYS) so it is not recreated for every entry.
 */
const ARRAY_PARAM_KEYS = [
  'filePaths',
  'directories',
  'prompts',
  'changed_files',
  'paths',
  'patterns',
  'queries',
]

const MAX_TAGGED_PARAM_LENGTH = 65_536
const ARG_TAG_PATTERN = /<\/?arg_(?:key|value)>/i
/**
 * A single-field provider arg-tag envelope: an optional leading `<arg_key>`
 * (the provider's tool parser sometimes consumes it), a BARE IDENTIFIER key,
 * and the `<arg_value>` opener. Requiring an identifier is what keeps ordinary
 * prose that merely mentions `arg_key` from ever being unwrapped.
 */
const SINGLE_ARG_TAG_PREFIX =
  /^\s*(?:<arg_key>)?([A-Za-z0-9_]+)<\/arg_key>\s*<arg_value>/i

/**
 * Unwrap a single-field provider arg-tag serialization such as
 * `key</arg_key><arg_value>VALUE</arg_value>` (the leading `<arg_key>` and
 * trailing `</arg_value>` may already have been consumed by the provider's
 * tool parser). Returns `{ [key]: value }` only for an unambiguous
 * single-field payload; anything with additional tag markers (multi-field or
 * truncated) is returned unchanged so schema validation still fails closed.
 *
 * The extracted value stays a STRING: this only strips the provider's wrapper
 * syntax, so the destination schema still validates (and parses) the field
 * itself.
 */
export function unwrapSingleArgTagObject(value: unknown): unknown {
  if (typeof value !== 'string' || value.length > MAX_TAGGED_PARAM_LENGTH) {
    return value
  }

  const prefix = value.match(SINGLE_ARG_TAG_PREFIX)
  const key = prefix?.[1]
  if (!prefix || !key) return value

  let unwrapped = value.slice(prefix[0].length)
  const closingTag = unwrapped.match(/<\/arg_value>\s*$/i)
  if (closingTag?.index !== undefined) {
    unwrapped = unwrapped.slice(0, closingTag.index)
  }

  // Additional tag markers indicate a multi-field or truncated serialization,
  // and an empty value carries no field content: fail closed so normal schema
  // validation rejects the original instead of treating wrapper syntax as a
  // real param value.
  if (!unwrapped.trim() || ARG_TAG_PATTERN.test(unwrapped)) return value

  return { [key]: unwrapped }
}

/**
 * Repairs a provider serialization that places a Basher command inside the
 * params string as `command</arg_key><arg_value>...`. The opening arg_key and
 * closing arg_value tags may already have been consumed by the provider's tool
 * parser. The tag parsing itself is the shared `unwrapSingleArgTagObject`
 * helper so the two entry points cannot drift apart; this narrower wrapper
 * only restricts the accepted field to `command`, so an envelope naming any
 * other field still fails closed under normal schema validation.
 */
function repairBasherTaggedParams(agentType: unknown, value: unknown): unknown {
  if (agentType !== 'basher') return value

  const unwrapped = unwrapSingleArgTagObject(value)
  if (
    unwrapped === null ||
    typeof unwrapped !== 'object' ||
    Array.isArray(unwrapped)
  ) {
    return value
  }
  const record = unwrapped as Record<string, unknown>
  return typeof record.command === 'string' ? unwrapped : value
}

/**
 * Repairs the common spawn_agents encodings produced by tool-calling models:
 * a stringified array, a double-stringified array, or stringified object
 * entries. Malformed/truncated values remain untouched so Zod fails closed.
 */
export function normalizeSpawnAgentList(value: unknown, depth = 0): unknown {
  const decoded = parseJsonBounded(value)

  // Detect and repair a comma-split fragment array: some transports
  // tokenize a stringified JSON array on every comma, producing an array
  // of string fragments that individually cannot parse as objects.
  const repaired = repairCommaSplitFragments(decoded)
  if (Array.isArray(decoded) && typeof repaired === 'string') {
    // Unrecoverable fragments collapsed to a single string — return it so
    // Zod emits one field-level error rather than one per fragment.
    return repaired
  }
  if (Array.isArray(repaired) && repaired !== decoded) {
    // Successfully recovered the original array — recurse to apply
    // per-entry repairs (stringified params, handoffs, etc.). Bound the
    // recursion at depth 2: parseJsonBounded maxDepth=3 means at most two
    // re-parse layers can produce a NEW array that differs from the
    // previous one; a third pass is a guaranteed no-op. This makes
    // termination explicit without relying on the maxDepth cap alone.
    if (depth >= 2) return repaired
    return normalizeSpawnAgentList(repaired, depth + 1)
  }

  const entries = Array.isArray(decoded) ? decoded : [decoded]
  return entries.map((entry) => {
    const parsedEntry = parseJsonBounded(entry)
    if (
      parsedEntry === null ||
      typeof parsedEntry !== 'object' ||
      Array.isArray(parsedEntry)
    ) {
      return entry
    }

    const record = parsedEntry as Record<string, unknown>
    const repairedRecord = { ...record }
    let repaired = false

    // A spawn entry is nested inside `agents`, so the top-level alias
    // normalizer cannot see its camelCase agentType. Accept the mechanical
    // alias without overriding an explicitly supplied canonical field.
    if (
      record.agent_type === undefined &&
      typeof record.agentType === 'string'
    ) {
      repairedRecord.agent_type = record.agentType
      repaired = true
    }

    const parsedHandoff = parseJsonBounded(record.handoff)
    if (
      typeof record.handoff === 'string' &&
      parsedHandoff !== null &&
      typeof parsedHandoff === 'object' &&
      !Array.isArray(parsedHandoff)
    ) {
      repairedRecord.handoff = parsedHandoff
      repaired = true
    }

    // A provider tool-call serializer can leak a single-field arg-tag envelope
    // (`key</arg_key><arg_value>VALUE</arg_value>`) into a string param instead
    // of a params object, and that happens for ANY agent type — not just
    // Basher. Unwrap it for every entry before the Basher-specific step below;
    // ambiguous payloads (multi-field or truncated) come back unchanged so
    // validation still fails closed.
    const unwrappedParams = unwrapSingleArgTagObject(record.params)
    const taggedParams = repairBasherTaggedParams(
      record.agent_type,
      record.params,
    )
    // Basher's command-only repair is the stricter form of the same unwrap, so
    // prefer its result when it fired and fall back to the general unwrap.
    const paramsValue =
      taggedParams === record.params ? unwrappedParams : taggedParams
    const parsedParams = parseJsonBounded(paramsValue)
    const canMergeParams =
      parsedParams === undefined ||
      (parsedParams !== null &&
        typeof parsedParams === 'object' &&
        !Array.isArray(parsedParams))

    if (canMergeParams) {
      const paramsRecord = {
        ...((parsedParams ?? {}) as Record<string, unknown>),
      }
      let paramsRepaired =
        paramsValue !== record.params || typeof record.params === 'string'

      // Provider tool-call serializers sometimes preserve an agent-specific
      // array as a JSON string inside an otherwise valid params object (for
      // example, `changed_files: "[...]"`). Decode only known array-shaped
      // handoff fields; leave commands, prompts, and arbitrary custom values
      // untouched so intentional strings are never reinterpreted as data.
      for (const key of ARRAY_PARAM_KEYS) {
        const value = paramsRecord[key]
        const parsedValue = parseJsonBounded(value)
        if (typeof value !== 'string' || !Array.isArray(parsedValue)) {
          continue
        }
        paramsRecord[key] = parsedValue.map((item) => parseJsonBounded(item))
        paramsRepaired = true
      }

      // Direct agent calls accept legacy top-level params and convert them
      // into the nested `params` object. Apply the same narrowly-scoped repair
      // to spawn_agents for Basher's explicit command field. Never derive a
      // shell command from `prompt`: prose is not executable authority.
      if (
        repairedRecord.agent_type === 'basher' &&
        typeof record.command === 'string' &&
        paramsRecord.command === undefined
      ) {
        paramsRecord.command = record.command
        paramsRepaired = true
      }

      // Recover labelled v3 gate tokens from prose after compaction; never bare
      // hex. Snapshot-scoped specialists still verify the fingerprint against
      // the live review bundle, so recovery does not grant authority.
      if (
        paramsRecord.snapshot_id === undefined &&
        typeof record.prompt === 'string'
      ) {
        const matches = [
          ...record.prompt.matchAll(
            /\b(?:Snapshot(?: ID| fingerprint)?(?:\s*\([^\n)]*\)|\s+to verify)?|snapshot_id)\s*:\s*`?([A-Za-z0-9][A-Za-z0-9._:-]{0,511})`?/gi,
          ),
        ]
        // Only recover gate-attestable tokens (v3: + 64 lowercase hex). Bare bundle
        // hex and short/cap.v2 labels must not be injected: non-advisory createSpecialist
        // requires ^v3:[a-f0-9]{64}$ and bare fill fails schema / contradicts recovery hints.
        const explicitSnapshot = matches.at(-1)?.[1]
        if (
          typeof explicitSnapshot === 'string' &&
          /^v3:[a-f0-9]{64}$/.test(explicitSnapshot)
        ) {
          paramsRecord.snapshot_id = explicitSnapshot
          paramsRepaired = true
        }
      }

      if (paramsRepaired) {
        repairedRecord.params = paramsRecord
        repaired = true
      }
    }

    return repaired ? repairedRecord : parsedEntry
  })
}

const OBVIOUS_EDIT_PLACEHOLDER =
  /^\s*[\[<{(]\s*(?:(?:see|use|same as|copy|paste|insert)\b[\s\S]*\b(?:above|below|patch|code|content|here)|(?:old|new|existing|current)\s+(?:code|content)\s+here)\s*[\]}>)]\s*$/i

/** True only for explicit prose placeholders that can never be file content. */
export function isObviousEditPlaceholder(value: string): boolean {
  return OBVIOUS_EDIT_PLACEHOLDER.test(value)
}

/**
 * Handles common replacement-key aliases emitted by some models while keeping
 * the documented schema stable. Equivalent aliases are consumed; conflicting
 * aliases remain so the strict replacement schema rejects ambiguous intent.
 */
export function normalizeReplacementAliases(val: unknown): unknown {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) {
    return val
  }

  const replacement = { ...(val as Record<string, unknown>) }
  for (const [target, aliases] of [
    ['oldString', ['old', 'old_str', 'old_string']],
    ['newString', ['new', 'new_str', 'new_string']],
  ] as const) {
    const stringAliases = aliases.filter(
      (key) => typeof replacement[key] === 'string',
    )
    if (replacement[target] === undefined && stringAliases.length > 0) {
      replacement[target] = replacement[stringAliases[0]]
    }

    for (const alias of stringAliases) {
      if (replacement[alias] === replacement[target]) {
        delete replacement[alias]
      }
    }
  }
  return replacement
}

const REPLACEMENT_PLACEHOLDER_KEYS = new Set([
  'oldString',
  'newString',
  'old',
  'new',
  'old_str',
  'new_str',
  'old_string',
  'new_string',
  'allowMultiple',
  'occurrenceIndex',
  'basedOnRead',
  'skipIfMissing',
])

/** Returns the first string value found among the given keys, else undefined. */
function firstDefinedReplacementString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string') return value
  }
  return undefined
}

/**
 * Drops only operation-less replacement placeholders such as `{}`,
 * `{ allowMultiple: false }`, or a pure empty->empty entry that only carries
 * placeholder-set keys (e.g. `{ oldString: '', newString: '', basedOnRead }`).
 * Some providers append one of these after an otherwise complete replacement
 * array; without this, the empty->empty entry would reach Zod and hard-fail
 * the entire transaction with `oldString cannot be empty` even when a valid
 * replacement is present. Entries carrying any unknown key remain untouched so
 * normal validation still reports misspelled real edits, and a one-sided edit
 * (empty oldString with real newString, or a real deletion) is kept so Zod
 * still surfaces the precise guidance.
 */
export function normalizeReplacementList(val: unknown): unknown {
  const replacements = coerceToArray(val)
  if (!Array.isArray(replacements)) return replacements

  return replacements.filter((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true
    const record = entry as Record<string, unknown>
    if (
      Object.keys(record).some((key) => !REPLACEMENT_PLACEHOLDER_KEYS.has(key))
    ) {
      return true
    }

    const oldValue = firstDefinedReplacementString(record, [
      'oldString',
      'old',
      'old_str',
      'old_string',
    ])
    const newValue = firstDefinedReplacementString(record, [
      'newString',
      'new',
      'new_str',
      'new_string',
    ])

    const oldEmpty = oldValue === undefined || oldValue === ''
    const newEmpty = newValue === undefined || newValue === ''
    if (oldEmpty && newEmpty) return false

    return oldValue !== undefined || newValue !== undefined
  })
}

export const TRANSACTION_EDIT_TYPES = [
  'str_replace',
  'replace_range',
  'structured',
  'create',
  'delete',
  'move',
  'rewrite_symbol',
  'patch',
  'write_file',
] as const

const TRANSACTION_EDIT_TYPE_SET = new Set<string>(TRANSACTION_EDIT_TYPES)

function canonicalizeTransactionEditType(rawType: unknown): string | undefined {
  if (typeof rawType !== 'string') return undefined
  const normalized = rawType
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
  return TRANSACTION_EDIT_TYPE_SET.has(normalized) ? normalized : undefined
}

/**
 * Repairs omitted edit_transaction discriminators only when the payload shape
 * identifies exactly one operation. Ambiguous content-only edits remain
 * untouched because they could be create or write_file operations.
 */
const FLAT_REPLACEMENT_KEYS = [
  'oldString',
  'newString',
  'allowMultiple',
  'occurrenceIndex',
  'basedOnRead',
  'skipIfMissing',
] as const
// Fields that belong to another edit type; their presence makes the shape
// ambiguous, so the flat lift does not apply.
const NON_STR_REPLACE_EDIT_KEYS = [
  'operation',
  'destinationPath',
  'diff',
  'content',
  'newContent',
  'symbol',
  'readCapability',
  'startLine',
  'endLine',
] as const

/**
 * Lift a single replacement written flat on a str_replace edit
 * (`{ path, type?: "str_replace", oldString, newString, basedOnRead? }`)
 * into `replacements: [{ ... }]`. Applies only when the type is absent or
 * str_replace, no `replacements` exist, and no other edit type's fields are
 * present; anything else is left for schema validation to reject.
 */
function liftFlatStrReplaceEdit(
  edit: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (typeof edit.oldString !== 'string' || typeof edit.newString !== 'string') return undefined
  if (edit.replacements !== undefined) return undefined
  if (
    edit.type !== undefined &&
    edit.type !== 'str_replace' &&
    canonicalizeTransactionEditType(edit.type) !== 'str_replace'
  )
    return undefined
  if (NON_STR_REPLACE_EDIT_KEYS.some((key) => edit[key] !== undefined)) return undefined
  const replacement: Record<string, unknown> = {}
  const rest: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(edit)) {
    if ((FLAT_REPLACEMENT_KEYS as readonly string[]).includes(key)) replacement[key] = value
    else rest[key] = value
  }
  return { ...rest, type: 'str_replace', replacements: [replacement] }
}

export function normalizeTransactionEditList(val: unknown): unknown {
  // PR-T4 wave 1: plain-text SEARCH/REPLACE edit blocks behind the
  // default-off OPENBUFF_EDIT_BLOCKS flag. The cheap marker guard keeps
  // every payload without that substring (including all plain JSON strings)
  // on the existing path below with zero behavior change. On any parse
  // error the original input is kept unchanged so the existing JSON
  // pipeline produces its structured diagnostic — a block-parse failure
  // only means the payload was not valid blocks, and the JSON repair
  // paths remain authoritative for everything else.
  let editsInput = val
  if (
    typeof val === 'string' &&
    areEditBlocksEnabled() &&
    val.includes('<<<<<<< SEARCH')
  ) {
    const parsedBlocks = parseEditBlocks(val)
    if ('edits' in parsedBlocks) {
      // Parsed blocks map onto the same shape the per-entry pipeline below
      // produces, so type inference, canonicalization, and bounds apply
      // unchanged. The input string itself is never mutated.
      editsInput = parsedBlocks.edits.map((edit) => ({
        type: 'str_replace' as const,
        path: edit.path,
        replacements: edit.replacements,
      }))
    }
  }

  const decoded = parseJsonBounded(editsInput)
  // A malformed/truncated serialized array must fail at `edits` itself. Do
  // not wrap it as a one-element array, which produces the misleading
  // `edits[0] expected object, received string` diagnostic and encourages the
  // model to retry the same broken payload.
  if (typeof val === 'string' && typeof decoded === 'string') return decoded

  const edits = coerceToArray(decoded)
  if (!Array.isArray(edits)) return edits

  return edits.map((entry) => {
    const parsedEntry = parseJsonBounded(entry)
    if (
      parsedEntry === null ||
      typeof parsedEntry !== 'object' ||
      Array.isArray(parsedEntry)
    ) {
      return entry
    }

    const edit = parsedEntry as Record<string, unknown>
    const lifted = liftFlatStrReplaceEdit(edit)
    if (lifted) return lifted
    if (
      typeof edit.type === 'string' &&
      TRANSACTION_EDIT_TYPE_SET.has(edit.type)
    ) {
      return parsedEntry
    }

    const candidateTypes: string[] = []
    if (edit.replacements !== undefined) candidateTypes.push('str_replace')
    if (edit.operation !== undefined) candidateTypes.push('structured')
    if (edit.destinationPath !== undefined) candidateTypes.push('move')
    if (edit.diff !== undefined) candidateTypes.push('patch')
    if (edit.symbol !== undefined && edit.content !== undefined) {
      candidateTypes.push('rewrite_symbol')
    } else if (edit.content !== undefined) {
      candidateTypes.push('create', 'write_file')
    }
    if (
      ((edit.startLine !== undefined &&
        edit.endLine !== undefined &&
        edit.expectedHash !== undefined) ||
        edit.readCapability !== undefined) &&
      edit.newContent !== undefined
    ) {
      candidateTypes.push('replace_range')
    }

    // Case/separator-only variant of a real type: canonicalize regardless of
    // shape (e.g. "Str-Replace" -> "str_replace").
    const canonicalType = canonicalizeTransactionEditType(edit.type)
    if (canonicalType) {
      return { ...edit, type: canonicalType }
    }

    // Omitted or genuinely-invalid type: infer only when the payload shape
    // identifies exactly one operation. Otherwise leave it for Zod to reject.
    return candidateTypes.length === 1
      ? { ...edit, type: candidateTypes[0] }
      : parsedEntry
  })
}

/** Only used for generating tool call strings before all tools are defined.
 *
 * @param toolName - The name of the tool to call
 * @param inputSchema - The zod schema for the tool. This is only used as type validation and is unused otherwise.
 * @param input - The input to the tool
 * @param endsAgentStep - Whether the agent should end its turn after this tool call
 */
export function $getToolCallString<Input>(params: {
  toolName: string
  inputSchema: z.ZodType<any, Input> | null
  input: Input
  endsAgentStep: boolean
}): string {
  const { toolName, input, endsAgentStep } = params
  const obj: Record<string, any> = {
    [toolNameParam]: toolName,
    ...input,
  }
  if (endsAgentStep) {
    obj[endsAgentStepParam] = endsAgentStep satisfies true
  }
  return [startToolTag, JSON.stringify(obj, null, 2), endToolTag].join('')
}

export function $getNativeToolCallExampleString<Input>(params: {
  toolName: string
  inputSchema: z.ZodType<any, Input> | null
  input: Input
  endsAgentStep?: boolean // unused
}): string {
  const { toolName, input } = params
  return [
    `<${toolName}_params_example>\n`,
    JSON.stringify(input, null, 2),
    `\n</${toolName}_params_example>`,
  ].join('')
}

/** Generates the zod schema for a single JSON tool result. */
export function jsonToolResultSchema<T extends JSONValue>(
  valueSchema: z.ZodType<T>,
) {
  return z.tuple([
    z.object({
      type: z.literal('json'),
      value: valueSchema,
    }) satisfies z.ZodType<ToolResultOutput>,
  ])
}

export const postEditCapabilitiesPartSchema = z
  .object({
    type: z.literal('json'),
    value: z
      .object({
        postEditCapabilities: z
          .array(
            z
              .object({
                path: z.string().min(1).max(4096),
                contentHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
                readCapability: z.string().min(1).max(4096),
              })
              .strict(),
          )
          .min(1)
          .max(FILESYSTEM_RESULT_MAX_CAPABILITIES)
          .superRefine((capabilities, ctx) => {
            const paths = new Set<string>()
            const tokens = new Set<string>()
            for (let index = 0; index < capabilities.length; index++) {
              const capability = capabilities[index]!
              const decoded = decodeReadCapabilityToken(
                capability.readCapability,
              )
              if (
                paths.has(capability.path) ||
                tokens.has(capability.readCapability) ||
                typeof decoded === 'string' ||
                decoded.tokenVersion !== 'v4' ||
                decoded.rawBasis?.scope !== 'whole' ||
                decoded.hash !== capability.contentHash
              ) {
                ctx.addIssue({
                  code: 'custom',
                  path: [index],
                  message:
                    'Post-edit authority requires unique paths and authenticated v4 whole raw capabilities.',
                })
              }
              paths.add(capability.path)
              tokens.add(capability.readCapability)
            }
          }),
      })
      .strict(),
  })
  .strict()

/** One edit result, optionally followed by its bounded confirmed authorities. */
export function editToolResultSchema<T extends JSONValue>(
  valueSchema: z.ZodType<T>,
) {
  const result = z.object({ type: z.literal('json'), value: valueSchema })
  return z.union([
    z.tuple([result]),
    z.tuple([result, postEditCapabilitiesPartSchema]),
  ])
}

/** Generates the zod schema for an empty tool result. */
export function emptyToolResultSchema() {
  return z.tuple([])
}

/** Generates the zod schema for a simple text tool result. */
export function textToolResultSchema() {
  return z.tuple([
    z.object({
      type: z.literal('json'),
      value: z.object({
        message: z.string(),
      }),
    }) satisfies z.ZodType<ToolResultOutput>,
  ])
}
