import { randomUUID } from 'node:crypto'

import {
  RETRY_POLICY,
  admitRequestAttempt,
  canAdmitRequestAttempt,
  classifyRetryableError,
  createRequestRetryBudget,
  getRetryAfterHeader,
  getRetryDelayMs,
  getRouteAttemptLimit,
  parseRetryAfterMs,
  waitForBackoffDelay,
} from '../retry-config'
import type { RetryExecutionOptions, RetryPolicy } from '../retry-config'
import { classifyNamedProviderFailure, isFailoverEligibleError } from './failover'
import { getErrorStatusCode } from '../error-utils'

export type AttemptRoute = Readonly<{ id: string; model: string; quotaKey?: string }>
export type RouteKind = 'named' | 'legacy'

export type AttemptDecision =
  | { type: 'stop' }
  | { type: 'retry'; delayMs: number }
  | { type: 'switch'; index: number; degrade: boolean }

const DEFAULT_ELAPSED_MS = 600_000
const MAX_TIMER_MS = 2_147_483_647

class ProviderTimeLimitError extends Error {
  constructor(readonly code: 'provider_deadline' | 'provider_attempt_timeout') {
    super(code === 'provider_deadline' ? 'Provider request deadline exceeded' : 'Provider attempt timed out')
    this.name = 'TimeoutError'
  }
}

export function waitForSignal<T>(operation: PromiseLike<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    // Attach handlers even if already aborted so a late rejection is consumed.
    Promise.resolve(operation).then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
    if (signal.aborted) onAbort()
  })
}

/** Own the upstream iterator; do not wait indefinitely for an uncooperative return. */
export async function* readProviderStream<T>(stream: AsyncIterable<T>, signal: AbortSignal) {
  const iterator = stream[Symbol.asyncIterator]()
  let completed = false
  try {
    while (true) {
      signal.throwIfAborted()
      const result = await waitForSignal(iterator.next(), signal)
      if (result.done) { completed = true; return }
      yield result.value
    }
  } finally {
    if (!completed && iterator.return) void Promise.resolve(iterator.return()).catch(() => {})
  }
}

function checkTimeout(ms: number, label: string) {
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_TIMER_MS)
    throw new Error(`${label} must be between 0 and ${MAX_TIMER_MS} ms`)
}

type RetryLedger = {
  budget: ReturnType<typeof createRequestRetryBudget>
  startedAt: number
  maxElapsedMs: number
  blockedQuota: Set<string>
  sequence: string
}

export type ProviderRepairCheckpoint = {
  ledger: RetryLedger
  routeIds: string[]
  index: number
  skipChatGptOAuth?: boolean
  chatGptOAuthRetried?: boolean
}

// Only an uncommitted handoff is resumable. No request payload, provider
// errors, tokens or raw options are retained; each entry is consumed once.
const repairsByOwner = new WeakMap<object, Map<string, ProviderRepairCheckpoint>>()
export function takeProviderRepair(owner: object, key: string) {
  const repairs = repairsByOwner.get(owner)
  const checkpoint = repairs?.get(key)
  repairs?.delete(key)
  return checkpoint
}
export function rememberProviderRepair(owner: object, key: string, checkpoint: ProviderRepairCheckpoint) {
  let repairs = repairsByOwner.get(owner)
  if (!repairs) repairsByOwner.set(owner, repairs = new Map())
  if (repairs.size >= 256) repairs.delete(repairs.keys().next().value!)
  repairs.set(key, checkpoint)
}

export function createRetryCoordinator<T extends AttemptRoute>(params: RetryExecutionOptions & {
  kind: RouteKind
  routes: readonly T[]
  signals: readonly AbortSignal[]
  resume?: RetryLedger
}) {
  const { routes, kind, resume } = params
  const policy: RetryPolicy = params.retryPolicy ?? RETRY_POLICY
  const maxElapsedMs = resume?.maxElapsedMs ?? policy.maxElapsedMs ?? DEFAULT_ELAPSED_MS
  const attemptTimeoutMs = policy.attemptTimeoutMs ?? maxElapsedMs
  checkTimeout(maxElapsedMs, 'Retry deadline')
  checkTimeout(attemptTimeoutMs, 'Provider attempt timeout')
  const budget = resume?.budget ?? createRequestRetryBudget(policy, routes[0]?.id ?? 'unresolved', routes.length)
  const requestDeadline = new AbortController()
  const signal = AbortSignal.any([...params.signals, requestDeadline.signal])
  const startedAt = resume?.startedAt ?? performance.now()
  const deadline = new ProviderTimeLimitError('provider_deadline')
  const elapsed = () => performance.now() - startedAt
  const remaining = () => Math.max(0, maxElapsedMs - elapsed())
  const timer = setTimeout(() => requestDeadline.abort(deadline), remaining())
  const check = () => {
    if (remaining() === 0) requestDeadline.abort(deadline)
    signal.throwIfAborted()
  }
  const blockedQuota = resume?.blockedQuota ?? new Set<string>()
  const sequence = resume?.sequence ?? randomUUID()
  let committed = false
  let lastError: unknown
  const quota = (route: T) => route.quotaKey ?? route.id
  const canAdmit = (route: T) => canAdmitRequestAttempt(policy, budget, route.id)
  const stop = { type: 'stop' } as const

  return {
    signal,
    check,
    canAdmit,
    get committed() { return committed },
    get lastError() { return lastError },
    commit() { committed = true },
    checkpoint() { return { budget, startedAt, maxElapsedMs, blockedQuota, sequence } },
    close() { clearTimeout(timer) },
    isDeadline() { return requestDeadline.signal.aborted && signal.reason === deadline },
    maxAttempts(route: T) { return getRouteAttemptLimit(policy, budget, route.id) },
    begin(route: T) {
      check()
      if (!canAdmit(route)) throw lastError ?? new Error('Provider attempt allowance exhausted')
      const attemptController = new AbortController()
      const attemptSignal = AbortSignal.any([signal, attemptController.signal])
      const timedOut = new ProviderTimeLimitError('provider_attempt_timeout')
      const attemptTimer = attemptTimeoutMs < remaining()
        ? setTimeout(() => attemptController.abort(timedOut), attemptTimeoutMs)
        : undefined
      let attemptId: string | undefined
      return {
        signal: attemptSignal,
        get id() { return attemptId },
        get number() { return budget.routeAttempts.get(route.id) ?? 0 },
        dispatch(reserve: () => void) {
          check()
          attemptSignal.throwIfAborted()
          if (attemptId !== undefined) throw new Error('Provider attempt already admitted')
          if (!canAdmit(route)) throw lastError ?? new Error('Provider attempt allowance exhausted')
          // Check the attempt budget before touching the durable spend ledger.
          reserve()
          admitRequestAttempt(policy, budget, route.id)
          attemptId = `${sequence}:${budget.attempts}`
        },
        failure(error: unknown) { return attemptSignal.aborted ? attemptSignal.reason : error },
        close() {
          clearTimeout(attemptTimer)
          attemptController.abort(new DOMException('Provider attempt closed', 'AbortError'))
        },
      }
    },
    remember(error: unknown) { lastError = error },
    decide(error: unknown, index: number, dispatched = true): AttemptDecision {
      lastError = error
      check()
      if (committed || budget.exhausted || budget.attempts >= budget.maxAttempts) return stop
      const current = routes[index]
      const failure = kind === 'named' ? classifyNamedProviderFailure(error) : undefined
      if (failure === 'terminal') return stop
      const fullHint = kind === 'named' ? parseRetryAfterMs({
        header: getRetryAfterHeader(error), now: policy.now?.(), maxDelayMs: Infinity,
      }) : undefined
      const rateBound = failure === 'quota' || failure === 'rate-limit' || (fullHint !== undefined && fullHint > 0)
      const next = routes.findIndex((route, i) => i > index && canAdmit(route) &&
        !blockedQuota.has(quota(route)) && (!rateBound || quota(route) !== quota(current)))
      const transition = (): AttemptDecision => {
        if (next < 0) return stop
        if (rateBound) blockedQuota.add(quota(current))
        return {
          type: 'switch', index: next,
          degrade: failure === 'authentication' || (kind === 'legacy' &&
            (getErrorStatusCode(error) === 401 || getErrorStatusCode(error) === 403)),
        }
      }
      if (failure === 'quota' || failure === 'authentication' || failure === 'unavailable' || failure === 'model-not-found')
        return transition()
      if (next >= 0 && (failure === 'transport' || failure === 'rate-limit')) return transition()
      if (dispatched && (classifyRetryableError(error, policy).retryable ||
          failure === 'transport' || failure === 'rate-limit') && canAdmit(current)) {
        const delayMs = fullHint ?? getRetryDelayMs(error, (budget.routeAttempts.get(current.id) ?? 1) - 1, policy)
        if (delayMs <= budget.maxWaitMs - budget.waitMs && delayMs < remaining() &&
            (fullHint === undefined || fullHint <= (policy.retryAfterMaxDelayMs ?? policy.maxDelayMs))) {
          budget.waitMs += delayMs
          return { type: 'retry', delayMs }
        }
        // Preserve legacy semantics: an over-budget requested wait fails closed.
        if (kind === 'legacy') { budget.exhausted = true; return stop }
      }
      return (failure === 'legacy-failover' || (kind === 'legacy' && isFailoverEligibleError(error)))
        ? transition() : stop
    },
    async sleep(delayMs: number, sleep = params.retrySleep ?? ((ms, signal) => waitForBackoffDelay({ delayMs: ms, signal }))) {
      check()
      await waitForSignal(sleep(delayMs, signal), signal)
      check()
    },
  }
}
