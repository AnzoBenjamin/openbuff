import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

import type {
  createSqliteVerificationEvidenceStore,
  VerificationAccessScope,
} from '../sqlite-evidence-store'
import { parseVcdWaveform, type ParsedVcdWaveform } from './hdl-vcd-pilot'

export type SqliteVerificationEvidenceStore = ReturnType<
  typeof createSqliteVerificationEvidenceStore
>

export type VcdUnknownValuePolicy = 'strict' | 'ignore-x-z' | 'mismatch-on-x'

export type VcdComparisonPolicy = Readonly<{
  selectedSignals: readonly string[]
  /** Optional clock signal used to count cycles (rising edges 0 -> 1). */
  clockSignal?: string
  /** Optional reset signal; when asserted (equals resetActiveValue), divergences are ignored. */
  resetSignal?: string
  /** Active level for resetSignal ('1' for active-high, '0' for active-low; default '1'). */
  resetActiveValue?: '0' | '1'
  /** Optional expected VCD timescale (e.g. '1ns'); mismatch makes comparison inconclusive. */
  expectedTimescale?: string
  /** How to treat 'x' / 'z' values (default: 'strict'). */
  unknownValuePolicy?: VcdUnknownValuePolicy
  /** Optional source location map: signalName -> 'rtl/counter.sv:42'. */
  signalSourceMap?: Readonly<Record<string, string>>
}>

export type VcdPolicyDivergence =
  | Readonly<{ status: 'match'; comparedCycles: number }>
  | Readonly<{
      status: 'diverged'
      cycle: number
      timestamp: number
      signal: string
      baselineValue: string
      candidateValue: string
      sourceLocation?: string
    }>
  | Readonly<{ status: 'inconclusive'; reason: string }>

export type VcdWaveformWindowSample = Readonly<{
  cycle: number
  timestamp: number
  values: Readonly<Record<string, string>>
}>

export type VcdWaveformNavigationWindow = Readonly<{
  artifactId: string
  centerCycle: number
  windowRadius: number
  totalCycles: number
  samples: readonly VcdWaveformWindowSample[]
  truncated: boolean
  byteWindow: Readonly<{ offset: number; length: number; totalBytes: number }>
}>

function containsUnknown(val: string): boolean {
  return /[xzXZ]/.test(val)
}

function buildCycleSeries(
  waveform: ParsedVcdWaveform,
  clockSignal?: string,
): readonly { cycle: number; timestamp: number; values: Readonly<Record<string, string>> }[] {
  if (!clockSignal) {
    return waveform.samples.map((s, idx) => ({
      cycle: idx,
      timestamp: s.time,
      values: s.values,
    }))
  }
  const out: { cycle: number; timestamp: number; values: Readonly<Record<string, string>> }[] = []
  let prevClk = '0'
  let cycle = 0
  for (const sample of waveform.samples) {
    const clk = sample.values[clockSignal] ?? prevClk
    if (prevClk !== '1' && clk === '1') {
      out.push({ cycle, timestamp: sample.time, values: sample.values })
      cycle++
    }
    prevClk = clk
  }
  return out
}

/**
 * Policy-aware VCD first-divergence comparison supporting clock rising-edge sampling,
 * reset masking, timescale assertion, unknown-value policy, and source location mapping.
 * Pure read-only analysis — executes zero code and is not a formal proof.
 */
export function compareVcdWithPolicy(input: {
  baseline: ParsedVcdWaveform
  candidate: ParsedVcdWaveform
  policy: VcdComparisonPolicy
}): VcdPolicyDivergence {
  const { baseline, candidate, policy } = input
  if (!baseline.complete || !candidate.complete) {
    return { status: 'inconclusive', reason: 'One or both VCD captures are incomplete or truncated.' }
  }
  if (baseline.timescale !== candidate.timescale) {
    return {
      status: 'inconclusive',
      reason: `Incompatible timescales: baseline="${baseline.timescale}" vs candidate="${candidate.timescale}".`,
    }
  }
  if (policy.expectedTimescale && baseline.timescale !== policy.expectedTimescale) {
    return {
      status: 'inconclusive',
      reason: `Captured timescale "${baseline.timescale}" does not match policy "${policy.expectedTimescale}".`,
    }
  }

  const baseSignals = new Set(baseline.signals.values())
  const candSignals = new Set(candidate.signals.values())
  const requiredSignals = [
    ...policy.selectedSignals,
    ...(policy.clockSignal ? [policy.clockSignal] : []),
    ...(policy.resetSignal ? [policy.resetSignal] : []),
  ]
  for (const sig of requiredSignals) {
    if (!baseSignals.has(sig) || !candSignals.has(sig)) {
      return {
        status: 'inconclusive',
        reason: `Required signal "${sig}" is missing from waveform capture.`,
      }
    }
  }

  const baseCycles = buildCycleSeries(baseline, policy.clockSignal)
  const candCycles = buildCycleSeries(candidate, policy.clockSignal)
  if (baseCycles.length === 0 || candCycles.length === 0) {
    return {
      status: 'inconclusive',
      reason: 'No comparable sample cycles found under the configured clock policy.',
    }
  }

  const len = Math.min(baseCycles.length, candCycles.length)
  const resetActive = policy.resetActiveValue ?? '1'
  const unknownPolicy = policy.unknownValuePolicy ?? 'strict'

  for (let i = 0; i < len; i++) {
    const b = baseCycles[i]!
    const c = candCycles[i]!
    if (b.timestamp !== c.timestamp) {
      return {
        status: 'inconclusive',
        reason: `Misaligned cycle ${i} timestamps: baseline=${b.timestamp} vs candidate=${c.timestamp}.`,
      }
    }

    // Mask cycles where reset is asserted in both captures.
    if (policy.resetSignal) {
      const bRst = b.values[policy.resetSignal]
      const cRst = c.values[policy.resetSignal]
      if (bRst === resetActive && cRst === resetActive) {
        continue
      }
    }

    for (const sig of policy.selectedSignals) {
      const bv = b.values[sig] ?? 'x'
      const cv = c.values[sig] ?? 'x'
      const hasUnknown = containsUnknown(bv) || containsUnknown(cv)

      if (unknownPolicy === 'ignore-x-z' && hasUnknown) {
        continue
      }
      if (unknownPolicy === 'mismatch-on-x' && hasUnknown) {
        return {
          status: 'diverged',
          cycle: b.cycle,
          timestamp: b.timestamp,
          signal: sig,
          baselineValue: bv,
          candidateValue: cv,
          ...(policy.signalSourceMap?.[sig] ? { sourceLocation: policy.signalSourceMap[sig] } : {}),
        }
      }
      if (bv !== cv) {
        return {
          status: 'diverged',
          cycle: b.cycle,
          timestamp: b.timestamp,
          signal: sig,
          baselineValue: bv,
          candidateValue: cv,
          ...(policy.signalSourceMap?.[sig] ? { sourceLocation: policy.signalSourceMap[sig] } : {}),
        }
      }
    }
  }

  if (baseCycles.length !== candCycles.length) {
    return {
      status: 'inconclusive',
      reason: `Unequal capture lengths: baseline has ${baseCycles.length} cycles, candidate has ${candCycles.length}.`,
    }
  }

  return { status: 'match', comparedCycles: len }
}

/**
 * Bounded waveform navigation using TV-04's SQLite evidence store byte-window reader.
 * Opening and navigating a VCD artifact executes zero code.
 */
export function navigateVcdArtifactWindow(input: {
  store: SqliteVerificationEvidenceStore
  scope: VerificationAccessScope
  artifactId: string
  centerCycle: number
  windowRadius?: number
  clockSignal?: string
  maxReadBytes?: number
}):
  | { ok: true; window: VcdWaveformNavigationWindow }
  | { ok: false; reason: string } {
  const maxBytes = input.maxReadBytes ?? 512 * 1024
  const read = input.store.readArtifactWindow({
    scope: input.scope,
    artifactId: input.artifactId,
    offsetBytes: 0,
    maxBytes,
  })
  if (!read.ok) {
    return { ok: false, reason: read.reason }
  }
  const parsed = parseVcdWaveform(read.chunk)
  if (!parsed.complete && !read.truncated) {
    return { ok: false, reason: 'VCD artifact could not be parsed completely.' }
  }
  const cycles = buildCycleSeries(parsed, input.clockSignal)
  const radius = Math.max(0, input.windowRadius ?? 2)
  const start = Math.max(0, input.centerCycle - radius)
  const end = Math.min(cycles.length - 1, input.centerCycle + radius)
  const slice = cycles.slice(start, end + 1)

  return {
    ok: true,
    window: Object.freeze({
      artifactId: input.artifactId,
      centerCycle: input.centerCycle,
      windowRadius: radius,
      totalCycles: cycles.length,
      samples: Object.freeze(slice),
      truncated: read.truncated,
      byteWindow: Object.freeze({
        offset: read.offsetBytes,
        length: read.returnedBytes,
        totalBytes: read.totalBytes,
      }),
    }),
  }
}

/**
 * Check whether an optional HDL simulator (iverilog or verilator) is available on the host.
 * Never auto-installs; reports explicit `unavailable` when absent.
 */
export function checkHdlSimulatorAvailability(
  simulator: 'iverilog' | 'verilator',
  executableOverride?: string,
): { available: true; version: string } | { available: false; reason: string } {
  const bin = executableOverride ?? simulator
  try {
    const flag = simulator === 'iverilog' ? '-V' : '--version'
    const out = execFileSync(bin, [flag], {
      encoding: 'utf8',
      timeout: 3_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const firstLine = out.split(/\r?\n/).find((l) => l.trim().length > 0) ?? bin
    return { available: true, version: firstLine.trim() }
  } catch {
    return {
      available: false,
      reason: `HDL simulator "${bin}" is not installed on this host (openbuff never auto-installs toolchains).`,
    }
  }
}

export type RunHdlVcdPilotInput = Readonly<{
  planId: string
  projectRoot: string
  scope: string
  baselineVcd: string
  candidateVcd: string
  policy: VcdComparisonPolicy
  /** Optional TV-04 SQLite store + access scope to persist the result and VCD artifacts. */
  evidenceStore?: SqliteVerificationEvidenceStore
  accessScope?: VerificationAccessScope
  /** If set, requires this host simulator to be installed; otherwise returns outcome: 'unavailable'. */
  requireSimulator?: 'iverilog' | 'verilator'
  simulatorExecutable?: string
}>

export function runHdlVcdPilot(input: RunHdlVcdPilotInput): Readonly<{
  result: VerificationResult
  baselineArtifactId?: string
  candidateArtifactId?: string
  divergence: VcdPolicyDivergence
}> {
  const manifestHash = createHash('sha256')
    .update(input.baselineVcd)
    .update('\0')
    .update(input.candidateVcd)
    .digest('hex')

  if (input.requireSimulator) {
    const sim = checkHdlSimulatorAvailability(input.requireSimulator, input.simulatorExecutable)
    if (!sim.available) {
      return Object.freeze({
        result: Object.freeze({
          schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
          resultId: `vcd-${randomUUID().slice(0, 8)}`,
          planId: input.planId,
          adapterId: 'hdl-vcd-pilot',
          adapterVersion: '1.0.0',
          toolchainVersion: 'unavailable',
          projectRoot: input.projectRoot,
          scope: input.scope,
          inputManifestHash: manifestHash,
          outcome: 'unavailable',
          freshness: 'fresh',
          claimKind: 'observation',
          parserComplete: false,
          payload: Object.freeze({ kind: 'trace' as const, artifactFormat: 'vcd' }),
          evidenceRefs: Object.freeze([]),
          notice: sim.reason,
        }),
        divergence: Object.freeze({ status: 'inconclusive' as const, reason: sim.reason }),
      })
    }
  }

  const divergence = compareVcdWithPolicy({
    baseline: parseVcdWaveform(input.baselineVcd),
    candidate: parseVcdWaveform(input.candidateVcd),
    policy: input.policy,
  })

  let result: VerificationResult
  if (divergence.status === 'inconclusive') {
    result = Object.freeze({
      schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
      resultId: `vcd-${randomUUID().slice(0, 8)}`,
      planId: input.planId,
      adapterId: 'hdl-vcd-pilot',
      adapterVersion: '1.0.0',
      toolchainVersion: 'vcd-reader 1.0',
      projectRoot: input.projectRoot,
      scope: input.scope,
      inputManifestHash: manifestHash,
      outcome: 'inconclusive',
      freshness: 'fresh',
      claimKind: 'observation',
      parserComplete: false,
      payload: Object.freeze({ kind: 'trace' as const, artifactFormat: 'vcd' }),
      evidenceRefs: Object.freeze([]),
      notice: `${divergence.reason} (Opening VCD executes zero code; waveform comparison is not formal proof.)`,
    })
  } else if (divergence.status === 'diverged') {
    const location = divergence.sourceLocation
      ? `${divergence.signal} (${divergence.sourceLocation})`
      : divergence.signal
    result = Object.freeze({
      schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
      resultId: `vcd-${randomUUID().slice(0, 8)}`,
      planId: input.planId,
      adapterId: 'hdl-vcd-pilot',
      adapterVersion: '1.0.0',
      toolchainVersion: 'vcd-reader 1.0',
      projectRoot: input.projectRoot,
      scope: input.scope,
      inputManifestHash: manifestHash,
      outcome: 'fail',
      freshness: 'fresh',
      claimKind: 'observation',
      parserComplete: true,
      payload: Object.freeze({
        kind: 'trace' as const,
        artifactFormat: 'vcd',
        firstDivergence: Object.freeze({
          cycleOrStep: divergence.cycle,
          signalOrLocation: location,
          detail: `At cycle ${divergence.cycle} (t=${divergence.timestamp}): expected ${divergence.baselineValue}, observed ${divergence.candidateValue}`,
        }),
      }),
      evidenceRefs: Object.freeze([]),
      notice: 'First waveform divergence identified (read-only VCD inspection; not formal proof).',
    })
  } else {
    result = Object.freeze({
      schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
      resultId: `vcd-${randomUUID().slice(0, 8)}`,
      planId: input.planId,
      adapterId: 'hdl-vcd-pilot',
      adapterVersion: '1.0.0',
      toolchainVersion: 'vcd-reader 1.0',
      projectRoot: input.projectRoot,
      scope: input.scope,
      inputManifestHash: manifestHash,
      outcome: 'pass',
      freshness: 'fresh',
      claimKind: 'observation',
      parserComplete: true,
      payload: Object.freeze({ kind: 'trace' as const, artifactFormat: 'vcd' }),
      evidenceRefs: Object.freeze([]),
      notice: `Matched across ${divergence.comparedCycles} cycle(s) under declared policy (read-only VCD observation; not formal proof).`,
    })
  }

  let baselineArtifactId: string | undefined
  let candidateArtifactId: string | undefined

  if (input.evidenceStore && input.accessScope) {
    const saved = input.evidenceStore.save({
      scope: input.accessScope,
      result,
      artifacts: [
        { kind: 'trace', content: input.baselineVcd },
        { kind: 'trace', content: input.candidateVcd },
      ],
    })
    if (saved.ok && saved.artifacts.length === 2) {
      baselineArtifactId = saved.artifacts[0]!.artifactId
      candidateArtifactId = saved.artifacts[1]!.artifactId
      result = saved.record.result
    }
  }

  return Object.freeze({ result, baselineArtifactId, candidateArtifactId, divergence })
}
