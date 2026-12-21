import {
  validateVerificationResult,
  type VerificationEffectClass,
  type VerificationOperation,
  type VerificationResult,
  type VerificationTier,
} from '@codebuff/common/types/toolchain-verification'

export type AdapterPrerequisiteStatus = Readonly<{
  available: boolean
  toolchainVersion?: string
  missing: readonly string[]
}>

export type VerificationAdapter = Readonly<{
  id: string
  version: string
  tier: VerificationTier
  supportedOperations: readonly VerificationOperation[]
  effectClass: VerificationEffectClass
  /** Pure path/root ownership matching — never executes commands or trusts index hints as execution permission. */
  ownsTarget: (relativePath: string) => boolean
  /** Host-side prerequisite check, advertised separately from registration or LSP capability. */
  checkPrerequisites: () => Promise<AdapterPrerequisiteStatus> | AdapterPrerequisiteStatus
  /** Versioned output decoder returning a candidate VerificationResult (validated by the host). */
  decodeOutput: (input: {
    planId: string
    projectRoot: string
    scope: string
    inputManifestHash: string
    stdout: string
    stderr: string
    exitCode: number
  }) => VerificationResult
}>

export type AdapterAvailabilityRow = Readonly<{
  id: string
  version: string
  tier: VerificationTier
  effectClass: VerificationEffectClass
  available: boolean
  toolchainVersion?: string
  missingPrerequisites: readonly string[]
}>

export type AdapterConformanceFixtures = Readonly<{
  positive: { stdout: string; stderr: string; exitCode: number }
  seededNegative: { stdout: string; stderr: string; exitCode: number }
  incomplete: { stdout: string; stderr: string; exitCode: number }
}>

export type AdapterConformanceReport = Readonly<{
  adapterId: string
  passed: boolean
  failures: readonly string[]
}>

const SAFE_ADAPTER_ID = /^[a-z0-9][a-z0-9._-]{1,63}$/

export function createVerificationAdapterRegistry() {
  const adapters = new Map<string, VerificationAdapter>()

  const register = (adapter: VerificationAdapter): { ok: true } | { ok: false; reason: string } => {
    if (!SAFE_ADAPTER_ID.test(adapter.id)) {
      return { ok: false, reason: `Invalid verification adapter id "${adapter.id}".` }
    }
    if (adapters.has(adapter.id)) {
      return { ok: false, reason: `Verification adapter "${adapter.id}" is already registered.` }
    }
    if (typeof adapter.version !== 'string' || !adapter.version.trim()) {
      return { ok: false, reason: 'Verification adapters require a nonempty version.' }
    }
    if (!Array.isArray(adapter.supportedOperations) || adapter.supportedOperations.length === 0 ||
      adapter.supportedOperations.some((operation) => !['check', 'compare', 'rank-candidates', 'inspect-artifact', 'investigate'].includes(operation))) {
      return { ok: false, reason: 'Verification adapters must declare supported operations from the current operation contract.' }
    }
    if (adapter.tier !== 'tier-1' && adapter.tier !== 'tier-2') {
      return { ok: false, reason: 'Verification adapters must declare a supported packaging tier.' }
    }
    if (!['artifact-read', 'isolated-local', 'external-preview', 'live-inspection', 'live-mutation'].includes(adapter.effectClass)) {
      return { ok: false, reason: 'Verification adapters must declare their permitted effect class.' }
    }
    adapters.set(adapter.id, adapter)
    return { ok: true }
  }

  const get = (id: string): VerificationAdapter | undefined => adapters.get(id)

  /**
   * Resolve owning adapters for a set of repository-relative paths.
   * Purely declarative: never executes commands discovered in index hits.
   */
  const resolveOwners = (
    relativePaths: readonly string[],
  ): ReadonlyMap<string, readonly string[]> => {
    const owned = new Map<string, string[]>()
    for (const relPath of relativePaths) {
      for (const [id, adapter] of adapters.entries()) {
        if (adapter.ownsTarget(relPath)) {
          const list = owned.get(id) ?? []
          list.push(relPath)
          owned.set(id, list)
        }
      }
    }
    const frozen = new Map<string, readonly string[]>()
    for (const [id, list] of owned.entries()) {
      frozen.set(id, Object.freeze(list))
    }
    return frozen
  }

  const listAvailability = async (): Promise<readonly AdapterAvailabilityRow[]> => {
    const rows: AdapterAvailabilityRow[] = []
    for (const adapter of adapters.values()) {
      const status = await adapter.checkPrerequisites()
      rows.push(
        Object.freeze({
          id: adapter.id,
          version: adapter.version,
          tier: adapter.tier,
          effectClass: adapter.effectClass,
          available: status.available,
          ...(status.toolchainVersion ? { toolchainVersion: status.toolchainVersion } : {}),
          missingPrerequisites: Object.freeze([...status.missing]),
        }),
      )
    }
    return Object.freeze(rows)
  }

  return { register, get, resolveOwners, listAvailability }
}

/**
 * TV-01 / TV-20 Adapter Conformance Kit:
 * Proves that an adapter produces a valid passing result on positive input,
 * a non-passing result on a seeded negative control, and never passes on incomplete output.
 */
export function runAdapterConformanceCheck(
  adapter: VerificationAdapter,
  fixtures: AdapterConformanceFixtures,
): AdapterConformanceReport {
  const failures: string[] = []
  if (typeof adapter.version !== 'string' || !adapter.version.trim()) failures.push('Adapter has no declared version.')
  if (!Array.isArray(adapter.supportedOperations) || adapter.supportedOperations.length === 0) failures.push('Adapter declares no supported operation.')
  const base = {
    planId: 'conformance-plan',
    projectRoot: '/conformance-repo',
    scope: 'conformance-scope',
    inputManifestHash: '0'.repeat(64),
  }

  const pos = adapter.decodeOutput({ ...base, ...fixtures.positive })
  const posValid = validateVerificationResult(pos)
  if (!posValid.ok) {
    failures.push(`Positive fixture produced invalid result: ${posValid.reason}`)
  } else if (pos.outcome !== 'pass') {
    failures.push(`Positive fixture expected outcome "pass", got "${pos.outcome}".`)
  }

  const neg = adapter.decodeOutput({ ...base, ...fixtures.seededNegative })
  const negValid = validateVerificationResult(neg)
  if (!negValid.ok) {
    failures.push(`Seeded negative fixture produced invalid result: ${negValid.reason}`)
  } else if (neg.outcome === 'pass') {
    failures.push('Seeded negative fixture illegally reported outcome "pass".')
  }

  const inc = adapter.decodeOutput({ ...base, ...fixtures.incomplete })
  const incValid = validateVerificationResult(inc)
  if (!incValid.ok) {
    failures.push(`Incomplete fixture produced invalid result: ${incValid.reason}`)
  } else if (inc.outcome === 'pass') {
    failures.push('Incomplete fixture illegally reported outcome "pass".')
  }

  return Object.freeze({
    adapterId: adapter.id,
    passed: failures.length === 0,
    failures: Object.freeze(failures),
  })
}
