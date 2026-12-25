import { createHash } from 'node:crypto'

import { getSystemProcessEnv } from '../../env'
import fs from 'node:fs'
import path from 'node:path'

import {
  VERIFICATION_SUPPORT_MATRIX,
  type VerificationSupportRow,
} from '@codebuff/common/util/verification-support-matrix'
import type { VerificationResult } from '@codebuff/common/types/toolchain-verification'

export type ProfileKillSwitchRegistry = Readonly<{
  isProfileDisabled: (profileId: string) => boolean
  disableProfile: (profileId: string, reason: string) => void
  enableProfile: (profileId: string) => void
  getDisabledProfiles: () => Readonly<Record<string, string>>
  /** Create an AbortController linked to a profile that aborts immediately if the profile is disabled mid-run. */
  createProfileAbortSignal: (profileId: string, parentSignal?: AbortSignal) => AbortSignal
}>

/**
 * TV-20a / TV-20b reversible per-profile feature flag / kill switch.
 * Disabling a profile cancels active runs for that profile safely, leaves retained
 * evidence viewable as historical data, and leaves unrelated profiles and legacy hooks intact.
 */
export function createProfileKillSwitch(options?: {
  initialDisabled?: readonly string[]
  envVar?: string
}): ProfileKillSwitchRegistry {
  const disabled = new Map<string, string>()
  const controllers = new Map<string, Set<AbortController>>()

  for (const id of options?.initialDisabled ?? []) {
    disabled.set(id, 'initial-configuration')
  }
  const envStr = options?.envVar ?? getSystemProcessEnv().OPENBUFF_VERIFY_DISABLE_PROFILES ?? ''
  for (const raw of envStr.split(',')) {
    const id = raw.trim()
    if (id) disabled.set(id, 'env:OPENBUFF_VERIFY_DISABLE_PROFILES')
  }

  const isProfileDisabled = (profileId: string) => disabled.has(profileId)

  const disableProfile = (profileId: string, reason: string) => {
    disabled.set(profileId, reason)
    const active = controllers.get(profileId)
    if (active) {
      for (const ctrl of active) {
        if (!ctrl.signal.aborted) {
          ctrl.abort(new Error(`Profile "${profileId}" disabled: ${reason}`))
        }
      }
      active.clear()
    }
  }

  const enableProfile = (profileId: string) => {
    disabled.delete(profileId)
  }

  const getDisabledProfiles = (): Readonly<Record<string, string>> => {
    const out: Record<string, string> = {}
    for (const [k, v] of disabled.entries()) out[k] = v
    return Object.freeze(out)
  }

  const createProfileAbortSignal = (
    profileId: string,
    parentSignal?: AbortSignal,
  ): AbortSignal => {
    const ctrl = new AbortController()
    if (disabled.has(profileId)) {
      ctrl.abort(new Error(`Profile "${profileId}" is disabled: ${disabled.get(profileId)}`))
      return ctrl.signal
    }
    if (parentSignal) {
      if (parentSignal.aborted) {
        ctrl.abort(parentSignal.reason)
        return ctrl.signal
      }
      parentSignal.addEventListener(
        'abort',
        () => ctrl.abort(parentSignal.reason),
        { once: true },
      )
    }
    let set = controllers.get(profileId)
    if (!set) {
      set = new Set()
      controllers.set(profileId, set)
    }
    set.add(ctrl)
    return ctrl.signal
  }

  return Object.freeze({
    isProfileDisabled,
    disableProfile,
    enableProfile,
    getDisabledProfiles,
    createProfileAbortSignal,
  })
}

export type PilotReceipt = Readonly<{
  profileId: string
  pilotId: string
  host: string
  recordedAt: string
  outcome: VerificationResult['outcome']
  resultId: string
  parserComplete: boolean
  integritySha256: string
}>

export type CoreReleaseGateAssessment = Readonly<{
  ready: boolean
  host: string
  requiredProfiles: readonly string[]
  satisfiedProfiles: readonly string[]
  missingOrFailedProfiles: readonly string[]
  learningRoundTripVerified: boolean
  parityVerified: boolean
  reasons: readonly string[]
}>

export function buildPilotReceipt(input: {
  profileId: string
  pilotId: string
  host: string
  result: VerificationResult
  recordedAt?: string
}): PilotReceipt {
  const body = {
    profileId: input.profileId,
    pilotId: input.pilotId,
    host: input.host,
    recordedAt: input.recordedAt ?? new Date().toISOString(),
    outcome: input.result.outcome,
    resultId: input.result.resultId,
    parserComplete: input.result.parserComplete,
  }
  const integritySha256 = createHash('sha256')
    .update(JSON.stringify(body))
    .digest('hex')
  return Object.freeze({ ...body, integritySha256 })
}

export function verifyPilotReceiptIntegrity(receipt: PilotReceipt): boolean {
  const { integritySha256, ...body } = receipt
  const expected = createHash('sha256').update(JSON.stringify(body)).digest('hex')
  return integritySha256 === expected
}

/**
 * TV-20b core release gate evaluator.
 * Requires valid, integrity-checked passing receipts for all 4 mandatory pilots
 * (TV-06, TV-07, TV-08, TV-08B) on the target host, verified second-session learning round trip,
 * and SDK/CLI/TUI parity. Never skips or auto-approves missing profiles.
 */
export function evaluateCoreReleaseGate(input: {
  host: string
  receipts: readonly PilotReceipt[]
  learningRoundTripVerified: boolean
  parityVerified: boolean
  supportMatrix?: readonly VerificationSupportRow[]
}): CoreReleaseGateAssessment {
  const matrix = input.supportMatrix ?? VERIFICATION_SUPPORT_MATRIX
  const requiredProfiles = matrix.map((r) => r.profileId)
  const satisfiedProfiles: string[] = []
  const missingOrFailedProfiles: string[] = []
  const reasons: string[] = []

  const byProfile = new Map(input.receipts.map((r) => [r.profileId, r]))

  for (const profileId of requiredProfiles) {
    const receipt = byProfile.get(profileId)
    if (!receipt) {
      missingOrFailedProfiles.push(profileId)
      reasons.push(`Missing pilot receipt for "${profileId}".`)
      continue
    }
    if (!verifyPilotReceiptIntegrity(receipt)) {
      missingOrFailedProfiles.push(profileId)
      reasons.push(`Tampered or invalid integrity digest on receipt for "${profileId}".`)
      continue
    }
    if (receipt.host !== input.host) {
      missingOrFailedProfiles.push(profileId)
      reasons.push(
        `Receipt host mismatch for "${profileId}": expected "${input.host}", got "${receipt.host}".`,
      )
      continue
    }
    if (receipt.outcome !== 'pass' || !receipt.parserComplete) {
      missingOrFailedProfiles.push(profileId)
      reasons.push(
        `Pilot "${profileId}" did not pass cleanly (outcome=${receipt.outcome}, parserComplete=${receipt.parserComplete}).`,
      )
      continue
    }
    satisfiedProfiles.push(profileId)
  }

  if (!input.learningRoundTripVerified) {
    reasons.push('Second-session learning round trip (TV-23) has not been verified.')
  }
  if (!input.parityVerified) {
    reasons.push('SDK / headless CLI / TUI inspection parity has not been verified.')
  }

  return Object.freeze({
    ready:
      missingOrFailedProfiles.length === 0 &&
      input.learningRoundTripVerified &&
      input.parityVerified,
    host: input.host,
    requiredProfiles: Object.freeze(requiredProfiles),
    satisfiedProfiles: Object.freeze(satisfiedProfiles),
    missingOrFailedProfiles: Object.freeze(missingOrFailedProfiles),
    learningRoundTripVerified: input.learningRoundTripVerified,
    parityVerified: input.parityVerified,
    reasons: Object.freeze(reasons),
  })
}

export function writePilotReceiptFile(receiptPath: string, receipt: PilotReceipt): void {
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true })
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8')
}
