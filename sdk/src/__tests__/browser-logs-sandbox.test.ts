import { expect, test } from 'bun:test'

import { captureBrowserHostPolicy, inspectChromeSandbox } from '../tools/browser-logs-policy'

const linuxReport = 'SUID Sandbox\tNo\nNamespace Sandbox\tYes\nPID namespaces\tYes\nNetwork namespaces\tYes\nSeccomp-BPF sandbox\tYes\nYou are adequately sandboxed.'

test('unreadable or incompatible renderer state is not a verified sandbox', () => {
  expect(inspectChromeSandbox(undefined)).toBe(false)
  expect(inspectChromeSandbox(linuxReport.replace('PID namespaces\tYes', 'PID namespaces\tNo'))).toBe(false)
  expect(inspectChromeSandbox(linuxReport.replace('Seccomp-BPF sandbox\tYes', 'Seccomp-BPF sandbox\tNo'))).toBe(false)
  expect(inspectChromeSandbox(linuxReport)).toBe(true)
})

test('requires the modern Namespace layer, PID namespaces, seccomp and a positive report', () => {
  const modernReport = linuxReport.replace('Namespace Sandbox\tYes', 'Layer 1 Sandbox\tNamespace')
  expect(inspectChromeSandbox(modernReport)).toBe(true)
  expect(inspectChromeSandbox(modernReport.replace('Layer 1 Sandbox\tNamespace', 'Layer 1 Sandbox\tNone'))).toBe(false)
  expect(inspectChromeSandbox(modernReport.replace('PID namespaces\tYes', 'PID namespaces\tNo'))).toBe(false)
  expect(inspectChromeSandbox(modernReport.replace('Seccomp-BPF sandbox\tYes', 'Seccomp-BPF sandbox\tNo'))).toBe(false)
  expect(inspectChromeSandbox(modernReport.replace('You are adequately sandboxed.', 'You are not adequately sandboxed.'))).toBe(false)
  expect(inspectChromeSandbox(`${modernReport}\nLayer 1 Sandbox\tNone`)).toBe(false)
  expect(inspectChromeSandbox(`${linuxReport}\nLayer 1 Sandbox\tNone`)).toBe(false)
})

test('degraded Chrome requires the exact captured host opt-in and is never allowed in PLAN', () => {
  expect(captureBrowserHostPolicy({}).sandbox).toBe('require-verified')
  expect(captureBrowserHostPolicy({ OPENBUFF_BROWSER_SANDBOX: 'true' }).sandbox).toBe('require-verified')
  const hostEnv = { OPENBUFF_BROWSER_SANDBOX: 'degraded' }
  expect(captureBrowserHostPolicy(hostEnv).sandbox).toBe('degraded')
  expect(captureBrowserHostPolicy(hostEnv, true).sandbox).toBe('require-verified')
})

test('grants capture exact HTTP(S) origins, not paths, credentials, alternate ports, or wildcards', () => {
  const env = { OPENBUFF_BROWSER_INTERACTION_ORIGINS: 'http://127.0.0.1:87, HTTPS://EXAMPLE.INVALID:443/, *, http://localhost:80/login, http://u@localhost' }
  const captured = captureBrowserHostPolicy(env)
  env.OPENBUFF_BROWSER_INTERACTION_ORIGINS = 'http://127.0.0.1:89'
  expect(captured.interactionOrigins).toEqual(['http://127.0.0.1:87', 'https://example.invalid'])
  expect(Object.isFrozen(captured.interactionOrigins)).toBe(true)
})
