import { createHash } from 'node:crypto'

import { redactSecretValues } from '@codebuff/common/util/redact-secrets'

import type {
  ActiveContextWork,
  ContextInputSource,
  ContextObligation,
} from '@codebuff/common/types/context-planner'

const MAX_INPUT_CHARS = 64_000
const MAX_SENTENCE_CHARS = 512
const MAX_OBLIGATIONS = 32
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/
const SHA256 = /^[a-f0-9]{64}$/
const CONTROLS = /[\x00-\x08\x0a-\x1f\x7f]/
const LIST_PREFIX = /^[ ]{0,3}(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?/
const CONTINUATION =
  /^(?:please[ ,]+)?(?:continue(?: (?:with )?(?:the )?(?:current|same) task)?|go ahead|carry on|keep going|proceed|resume)[.!?]*$/i
const NEW_TASK = /^new task(?:\s*[:—]\s*|[.!]?$)/i

function record(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
    ? (value as Record<string, unknown>)
    : undefined
}

function validScope(scope: unknown): scope is string {
  return (
    typeof scope === 'string' &&
    scope.length > 0 &&
    scope.length <= 512 &&
    scope.trim() === scope &&
    !/[\x00-\x1f\x7f]/.test(scope) &&
    redactSecretValues(scope) === scope
  )
}

function opaqueId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 256 &&
    OPAQUE_ID.test(value) &&
    redactSecretValues(value) === value
  )
}

function sha256(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && SHA256.test(value)
}

function cloneSource(
  value: unknown,
  strictArchive: boolean,
): ContextInputSource | undefined {
  const source = record(value)
  if (!source) return undefined
  const { runId, userInputId, kind } = source
  if (
    !opaqueId(runId) ||
    !opaqueId(userInputId) ||
    (kind !== 'user' && kind !== 'steering')
  ) {
    return undefined
  }
  const archived = record(source.archivedMessage)
  if (archived?.role === 'user' && sha256(archived.messageId)) {
    return {
      runId,
      userInputId,
      kind,
      archivedMessage: { role: 'user', messageId: archived.messageId },
    }
  }
  if (strictArchive && source.archivedMessage !== undefined) return undefined
  return { runId, userInputId, kind }
}

function eventKey(source: ContextInputSource): string {
  return JSON.stringify([source.runId, source.userInputId])
}

type Sentence = { text: string; startChar: number; endChar: number }
type Directive = Pick<ContextObligation, 'actionKey' | 'polarity'> & {
  correction: boolean
}

function directive(text: string): Directive | undefined {
  if (text.endsWith('?')) return undefined
  const match =
    /^(?:(Correction:[ \t]*|Actually,[ \t]+))?(Do not|Never|You must not|You must|You may)[ \t]+(.+)$/i.exec(
      text,
    )
  if (!match) return undefined
  const verb = match[2].toLowerCase()
  // Do not normalize case, punctuation inside the action, qualifiers, or code.
  const actionKey = match[3].replace(/[.!]+$/, '').trim()
  if (!actionKey) return undefined
  return {
    actionKey,
    polarity:
      verb === 'you must'
        ? 'required'
        : verb === 'you may'
          ? 'allowed'
          : 'prohibited',
    correction: match[1] !== undefined,
  }
}

function safeText(text: string): boolean {
  return (
    text.length > 0 &&
    text.length <= MAX_SENTENCE_CHARS &&
    text.trim() === text &&
    !CONTROLS.test(text) &&
    redactSecretValues(text) === text
  )
}

function goalText(text: string): boolean {
  return (
    !/^(?:["'“‘`<>]|\/)/.test(text) &&
    !CONTINUATION.test(text) &&
    !NEW_TASK.test(text)
  )
}

function* sentences(line: string, offset: number): Generator<Sentence> {
  let start = 0
  let quote: string | undefined
  let ticks = 0
  for (let i = 0; i <= line.length; i++) {
    const char = line[i]
    if (char === '\\' && i + 1 < line.length && !ticks) {
      i++
      continue
    }
    if (char === '`' && !quote) {
      let count = 1
      while (line[i + count] === '`') count++
      if (!ticks) ticks = count
      else if (ticks === count) ticks = 0
      i += count - 1
      continue
    }
    const closesSentence = quote === char && /[.!?]/.test(line[i - 1] ?? '')
    if (!ticks) {
      if (quote && char === quote) quote = undefined
      else if (!quote) {
        if (char === '"' || char === '“' || char === '‘') {
          quote = char === '“' ? '”' : char === '‘' ? '’' : char
        } else if (char === "'" && (i === 0 || /[\s(]/.test(line[i - 1]))) {
          quote = char
        }
      }
    }
    if (
      char !== undefined &&
      (quote ||
        ticks ||
        !(closesSentence || /[.!?]/.test(char)) ||
        (i + 1 < line.length && !/\s/.test(line[i + 1])))
    )
      continue
    const raw = line.slice(start, char === undefined ? i : i + 1)
    const text = raw.trim()
    if (text) {
      const startChar = offset + start + raw.length - raw.trimStart().length
      yield { text, startChar, endChar: startChar + text.length }
    }
    start = i + 1
  }
}

function* visibleSentences(text: string): Generator<Sentence | 'omitted'> {
  let fence: string | undefined
  let quoted = false
  for (const match of text.matchAll(/[^\r\n]+|\r\n|[\r\n]/g)) {
    const line = match[0]
    // Newline tokens are delimiters; whitespace-only or empty lines end a quote.
    if (/^[\r\n]/.test(line)) {
      if (match.index === 0 || /[\r\n]/.test(text[match.index - 1]))
        quoted = false
      continue
    }
    if (!line.trim()) {
      quoted = false
      continue
    }
    if (fence) {
      const closer = /^\s*(`{3,}|~{3,})\s*$/.exec(line)?.[1]
      if (closer && closer[0] === fence[0] && closer.length >= fence.length)
        fence = undefined
      continue
    }
    if (/^\s*>/.test(line)) {
      quoted = true
      continue
    }
    const prefix = LIST_PREFIX.exec(line)![0].length
    const body = line.slice(prefix)
    const opener = /^\s*(`{3,}|~{3,})/.exec(body)?.[1]
    if (opener) {
      quoted = false
      fence = opener
      continue
    }
    if (quoted || /^(?: {4}| {0,3}\t)/.test(line)) continue
    if (redactSecretValues(body) !== body) {
      // Omit rather than clip or redact: any retained source span is exact.
      yield 'omitted'
      continue
    }
    yield* sentences(body, match.index + prefix)
  }
}

function obligationId(
  scope: string,
  text: string,
  source: ContextObligation['source'],
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        scope,
        source.runId,
        source.userInputId,
        source.kind,
        source.archivedMessage?.messageId,
        source.startChar,
        source.endChar,
        text,
      ]),
    )
    .digest('hex')
}

/** Invoke only on caller-admitted user/steering events, never on transcript messages. */
export function applyTrustedContextInput(
  current: ActiveContextWork | undefined,
  input: { scope: string; text: string; source: ContextInputSource },
): ActiveContextWork | undefined {
  const { scope, text } = input
  const previous = current?.scope === scope ? current : undefined
  const source = cloneSource(input.source, false)
  if (!validScope(scope) || !source || typeof text !== 'string') return previous
  // Deduplicate by admission identity, not payload. Once references are evicted
  // or reset, the caller must still avoid replaying those old admissions.
  const key = eventKey(source)
  if (
    (previous?.goal && eventKey(previous.goal.source) === key) ||
    previous?.obligations.some((o) => eventKey(o.source) === key)
  )
    return previous

  const capped = text.length > MAX_INPUT_CHARS
  const prefix = capped ? text.slice(0, MAX_INPUT_CHARS) : text
  const admitted = capped
    ? prefix.slice(
        0,
        Math.max(prefix.lastIndexOf('\n'), prefix.lastIndexOf('\r')) + 1,
      )
    : prefix
  let omitted = capped
  let reset = false
  let first = true
  let changed = false
  let goal = previous?.goal
  let obligations = previous?.obligations.slice() ?? []
  for (const item of visibleSentences(admitted)) {
    if (item === 'omitted') {
      omitted = true
      first = false
      continue
    }
    let { text: sentence, startChar } = item
    if (first) {
      first = false
      const marker = NEW_TASK.exec(sentence)?.[0]
      if (marker) {
        reset = true
        goal = undefined
        obligations = []
        sentence = sentence.slice(marker.length)
        startChar += marker.length
        if (!sentence) continue
      }
    }
    const parsed = directive(sentence)
    if (!parsed && (goal || !goalText(sentence))) continue
    if (!safeText(sentence) || (parsed && !safeText(parsed.actionKey))) {
      omitted = true
      continue
    }
    if (!parsed) {
      goal = { text: sentence, source }
    } else {
      const span = { ...source, startChar, endChar: item.endChar }
      const id = obligationId(scope, sentence, span)
      if (parsed.correction) {
        obligations = obligations.map((o) =>
          o.actionKey === parsed.actionKey && !o.supersededBy
            ? { ...o, supersededBy: id }
            : o,
        )
      }
      obligations.push({
        id,
        text: sentence,
        actionKey: parsed.actionKey,
        polarity: parsed.polarity,
        source: span,
      })
      if (obligations.length > MAX_OBLIGATIONS) {
        // Supersession edges go forward, so removing the earliest superseded
        // record cannot leave any retained edge dangling.
        const superseded = obligations.findIndex(
          (o) => o.supersededBy !== undefined,
        )
        obligations.splice(Math.max(0, superseded), 1)
        omitted = true
      }
    }
    changed = true
  }
  if (reset && !changed) {
    goal = previous?.goal
    obligations = previous?.obligations ?? []
  }
  const truncated =
    omitted || (!(reset && changed) && previous?.truncated === true)
  if (!changed && (!truncated || previous?.truncated)) return previous
  const revision = (previous?.revision ?? 0) + 1
  if (!Number.isSafeInteger(revision)) return previous
  return {
    schemaVersion: 1,
    scope,
    revision,
    obligations,
    ...(goal ? { goal } : {}),
    ...(truncated ? { truncated: true } : {}),
  }
}

function boundedInteger(
  value: unknown,
  min: number,
  max: number,
): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    min <= value &&
    value <= max
  )
}

/** Check structural consistency and clone a persisted value; this is not authentication. */
export function restoreActiveContextWork(
  stored: unknown,
  scope: string,
): ActiveContextWork | undefined {
  const work = record(stored)
  if (
    !validScope(scope) ||
    work?.schemaVersion !== 1 ||
    work.scope !== scope ||
    !boundedInteger(work.revision, 1, Number.MAX_SAFE_INTEGER) ||
    !Array.isArray(work.obligations) ||
    work.obligations.length > MAX_OBLIGATIONS ||
    (work.truncated !== undefined && typeof work.truncated !== 'boolean')
  )
    return undefined

  const sources = new Map<
    string,
    { kind: ContextInputSource['kind']; archive?: string; end: number }
  >()
  const trackSource = (
    source: ContextInputSource,
    start: number,
    end: number,
  ) => {
    const key = eventKey(source)
    const archive = source.archivedMessage?.messageId
    const previous = sources.get(key)
    if (
      previous &&
      (previous.kind !== source.kind ||
        previous.archive !== archive ||
        previous.end > start)
    )
      return false
    sources.set(key, { kind: source.kind, archive, end })
    return true
  }

  let goal: ActiveContextWork['goal']
  if (work.goal !== undefined) {
    const saved = record(work.goal)
    const source = cloneSource(saved?.source, true)
    if (
      !source ||
      typeof saved?.text !== 'string' ||
      !safeText(saved.text) ||
      !goalText(saved.text) ||
      directive(saved.text)
    )
      return undefined
    goal = { text: saved.text, source }
    trackSource(source, 0, 0)
  }

  const obligations: ContextObligation[] = []
  const seen = new Set<string>()
  const corrections = new Set<string>()
  for (const value of work.obligations) {
    const saved = record(value)
    const locator = record(saved?.source)
    const source = cloneSource(locator, true)
    const startChar = locator?.startChar
    const endChar = locator?.endChar
    if (
      !source ||
      !saved ||
      typeof saved.text !== 'string' ||
      !safeText(saved.text) ||
      !boundedInteger(startChar, 0, MAX_INPUT_CHARS - 1) ||
      !boundedInteger(endChar, startChar + 1, MAX_INPUT_CHARS) ||
      endChar - startChar !== saved.text.length ||
      !trackSource(source, startChar, endChar)
    )
      return undefined
    const span = { ...source, startChar, endChar }
    const parsed = directive(saved.text)
    const { id, supersededBy } = saved
    if (
      !parsed ||
      !safeText(parsed.actionKey) ||
      saved.polarity !== parsed.polarity ||
      saved.actionKey !== parsed.actionKey ||
      !sha256(id) ||
      id !== obligationId(scope, saved.text, span) ||
      seen.has(id) ||
      (supersededBy !== undefined && !sha256(supersededBy))
    )
      return undefined
    seen.add(id)
    if (parsed.correction) corrections.add(id)
    obligations.push({
      id,
      text: saved.text,
      actionKey: parsed.actionKey,
      polarity: parsed.polarity,
      source: span,
      ...(supersededBy ? { supersededBy } : {}),
    })
  }
  // Replay the relationship between retained records to reject both forged
  // links and removed links. Eviction may remove the older side only.
  const latestCorrection = new Map<string, string>()
  for (let i = obligations.length - 1; i >= 0; i--) {
    const o = obligations[i]
    if (o.supersededBy !== latestCorrection.get(o.actionKey)) return undefined
    if (corrections.has(o.id)) latestCorrection.set(o.actionKey, o.id)
  }
  if (
    sources.size > work.revision ||
    (!goal && !obligations.length && !work.truncated)
  )
    return undefined
  return {
    schemaVersion: 1,
    scope,
    revision: work.revision,
    obligations,
    ...(goal ? { goal } : {}),
    ...(work.truncated !== undefined ? { truncated: work.truncated } : {}),
  }
}

export type RenderedActiveContextWork = Pick<
  ActiveContextWork,
  'goal' | 'obligations' | 'truncated'
> & {
  conflictingActionKeys: string[]
}

/** Typed prompt input only; the planner owns packet formatting and token budgets. */
export function renderActiveContextWork(
  work: ActiveContextWork | undefined,
): RenderedActiveContextWork | undefined {
  if (!work) return undefined
  const obligations = work.obligations.filter(
    (o) => o.supersededBy === undefined,
  )
  const actions = new Map<string, number>()
  for (const { actionKey, polarity } of obligations) {
    actions.set(
      actionKey,
      (actions.get(actionKey) ?? 0) | (polarity === 'prohibited' ? 1 : 2),
    )
  }
  return {
    ...(work.goal ? { goal: work.goal } : {}),
    obligations,
    conflictingActionKeys: [...actions]
      .filter(([, mask]) => mask === 3)
      .map(([key]) => key),
    ...(work.truncated ? { truncated: true } : {}),
  }
}
