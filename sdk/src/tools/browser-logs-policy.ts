import { isReadOnlyBrowserAction } from '@codebuff/common/tools/browser-policy'

import type { BrowserAction, BrowserResponse } from '@codebuff/common/browser-actions'

export type BrowserHostPolicy = Readonly<{
  sandbox: 'require-verified' | 'degraded'
  interactionOrigins: readonly string[]
  restrictOrigins: boolean
  planOnly: boolean
}>

export function httpBrowserOrigin(value: string): string | undefined {
  try {
    const url = new URL(value)
    if ((url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username && !url.password && !url.hostname.includes('*')) return url.origin
  } catch { /* Not a URL. */ }
  return undefined
}

/** Only the captured host environment is an authority. Never use spawn params or tool input. */
export function captureBrowserHostPolicy(
  env: Readonly<Record<string, string | undefined>>,
  planOnly = false,
): BrowserHostPolicy {
  const origins = new Set<string>()
  for (const raw of (env.OPENBUFF_BROWSER_INTERACTION_ORIGINS ?? '').split(',')) {
    const value = raw.trim()
    const origin = httpBrowserOrigin(value)
    if (!origin || !/^https?:\/\/[^/?#\\]+\/?$/i.test(value)) continue
    origins.add(origin)
  }
  return Object.freeze({
    sandbox: !planOnly && env.OPENBUFF_BROWSER_SANDBOX === 'degraded' ? 'degraded' : 'require-verified',
    interactionOrigins: Object.freeze([...origins]),
    restrictOrigins: env.OPENBUFF_BROWSER_INTERACTION_ORIGINS !== undefined || env.OPENBUFF_BROWSER_SANDBOX === 'degraded',
    planOnly,
  })
}

export function permitsBrowserUrl(policy: BrowserHostPolicy, url: string): boolean {
  if (url === 'about:blank') return true
  const origin = httpBrowserOrigin(url)
  return !!origin && (!policy.restrictOrigins || policy.interactionOrigins.includes(origin))
}

export function checkBrowserHostAction(
  action: BrowserAction,
  policy: BrowserHostPolicy,
  normalize: (url: string) => string,
): void {
  if (!isReadOnlyBrowserAction(action) && (policy.planOnly || !policy.interactionOrigins.length)) {
    throw new BrowserToolError('policy_denied', policy.planOnly
      ? 'PLAN permits browser inspection only.'
      : 'Browser interaction requires an exact origin grant in the captured host policy.')
  }
  const pending: BrowserAction[] = [action]
  while (pending.length) {
    const step = pending.pop()!
    if (step.type === 'diagnose') {
      for (const child of step.steps) pending.push(child.action)
      continue
    }
    const url = step.type === 'start' || step.type === 'navigate' ||
      (step.type === 'tab' && step.operation === 'create') ? step.url : undefined
    if (url !== undefined && !permitsBrowserUrl(policy, normalize(url)))
      throw new BrowserToolError('origin_denied', 'Browser URL is outside the captured HTTP(S) origin policy.')
    if (step.type === 'cookie' && (step.domain || step.operation === 'clear' ||
      (step.url !== undefined && !policy.interactionOrigins.includes(httpBrowserOrigin(step.url) ?? '')))) {
      throw new BrowserToolError('origin_denied', 'Cookie operations must use a granted URL without domain or clear-all scope.')
    }
  }
}

/** Chromium's private chrome://sandbox report, not an OS egress or filesystem claim. */
export function inspectChromeSandbox(report: unknown): boolean {
  if (typeof report !== 'string') return false
  const rows = new Map<string, string>()
  const lines = report.split(/\r?\n/).map(line => line.trim())
  for (const line of lines) {
    const row = /^(Layer 1 Sandbox|Namespace Sandbox|SUID Sandbox|PID namespaces|Seccomp-BPF sandbox)[\t ]+([^\t]+)$/i.exec(line)
    if (!row) continue
    const key = row[1]!.toLowerCase()
    if (rows.has(key)) return false
    rows.set(key, row[2]!.trim())
  }
  const layer1 = rows.get('layer 1 sandbox')
  const hasLayer1 = layer1 !== undefined
    ? layer1 === 'Namespace' && rows.get('namespace sandbox') !== 'No'
    : rows.get('namespace sandbox') === 'Yes' || rows.get('suid sandbox') === 'Yes'
  return hasLayer1 && rows.get('pid namespaces') === 'Yes' &&
    rows.get('seccomp-bpf sandbox') === 'Yes' &&
    lines.includes('You are adequately sandboxed.')
}

export class BrowserToolError extends Error {
  constructor(readonly failure: NonNullable<BrowserResponse['failure']>, message: string) {
    super(message)
  }
}
