import { randomUUID } from 'node:crypto'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

import type { VerificationAdapter } from '../adapter-registry'

export type ParsedVcdWaveform = Readonly<{
  timescale: string | null
  signals: ReadonlyMap<string, string> // idCode -> signalName
  samples: readonly Readonly<{ time: number; values: Readonly<Record<string, string>> }>[]
  complete: boolean
}>

export type VcdDivergenceResult =
  | Readonly<{ status: 'match' }>
  | Readonly<{ status: 'diverged'; cycleOrStep: number; signal: string; baselineValue: string; candidateValue: string }>
  | Readonly<{ status: 'inconclusive'; reason: string }>

/**
 * Pure read-only VCD (Value Change Dump) parser — opening a recording executes zero code.
 */
export function parseVcdWaveform(vcdText: string): ParsedVcdWaveform {
  const signals = new Map<string, string>()
  const samples: { time: number; values: Record<string, string> }[] = []
  let timescale: string | null = null
  let sawEndDefinitions = false
  let currentTime: number | null = null
  const currentValues: Record<string, string> = {}

  const lines = vcdText.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (!line) continue
    if (line.includes('TRUNCATED')) {
      return Object.freeze({ timescale, signals, samples: Object.freeze([]), complete: false })
    }
    if (line.startsWith('$timescale')) {
      const inline = line.replace('$timescale', '').replace('$end', '').trim()
      timescale = inline || (lines[i + 1]?.trim() ?? null)
      continue
    }
    if (line.startsWith('$var')) {
      const parts = line.split(/\s+/)
      // $var <type> <size> <id> <name> $end
      if (parts.length >= 5) {
        signals.set(parts[3]!, parts[4]!)
      }
      continue
    }
    if (line.startsWith('$enddefinitions')) {
      sawEndDefinitions = true
      continue
    }
    if (!sawEndDefinitions) continue

    if (line.startsWith('#')) {
      if (currentTime !== null) {
        samples.push({ time: currentTime, values: { ...currentValues } })
      }
      const parsedTime = Number(line.slice(1))
      if (!Number.isFinite(parsedTime)) {
        return Object.freeze({ timescale, signals, samples: Object.freeze([]), complete: false })
      }
      currentTime = parsedTime
      continue
    }

    // Scalar change: 0!, 1!, x!, z!
    if (/^[01xzXZ]\S+$/.test(line)) {
      const val = line[0]!.toLowerCase()
      const id = line.slice(1)
      const name = signals.get(id)
      if (name) currentValues[name] = val
    } else if (/^[bB][01xzXZ]+\s+\S+$/.test(line)) {
      const [bits, id] = line.split(/\s+/)
      const name = signals.get(id!)
      if (name) currentValues[name] = bits!.toLowerCase()
    }
  }

  if (currentTime !== null) {
    samples.push({ time: currentTime, values: { ...currentValues } })
  }

  return Object.freeze({
    timescale,
    signals,
    samples: Object.freeze(samples.map((s) => Object.freeze({ time: s.time, values: Object.freeze(s.values) }))),
    complete: sawEndDefinitions && samples.length > 0,
  })
}

export function findFirstVcdDivergence(input: {
  baseline: ParsedVcdWaveform
  candidate: ParsedVcdWaveform
  selectedSignals: readonly string[]
}): VcdDivergenceResult {
  if (!input.baseline.complete || !input.candidate.complete) {
    return { status: 'inconclusive', reason: 'One or both VCD captures are incomplete or truncated.' }
  }
  if (input.baseline.timescale !== input.candidate.timescale) {
    return {
      status: 'inconclusive',
      reason: `Incompatible timescales: baseline="${input.baseline.timescale}" vs candidate="${input.candidate.timescale}".`,
    }
  }

  const baseSignalNames = new Set(input.baseline.signals.values())
  const candSignalNames = new Set(input.candidate.signals.values())
  for (const sig of input.selectedSignals) {
    if (!baseSignalNames.has(sig) || !candSignalNames.has(sig)) {
      return { status: 'inconclusive', reason: `Selected signal "${sig}" is missing from waveform capture.` }
    }
  }

  const len = Math.min(input.baseline.samples.length, input.candidate.samples.length)
  for (let i = 0; i < len; i++) {
    const bSample = input.baseline.samples[i]!
    const cSample = input.candidate.samples[i]!
    if (bSample.time !== cSample.time) {
      return {
        status: 'inconclusive',
        reason: `Misaligned timestamps at step ${i}: ${bSample.time} vs ${cSample.time}.`,
      }
    }
    for (const sig of input.selectedSignals) {
      const bv = bSample.values[sig] ?? 'x'
      const cv = cSample.values[sig] ?? 'x'
      if (bv !== cv) {
        return {
          status: 'diverged',
          cycleOrStep: bSample.time,
          signal: sig,
          baselineValue: bv,
          candidateValue: cv,
        }
      }
    }
  }

  return { status: 'match' }
}

export function createHdlVcdDivergenceAdapter(options: {
  selectedSignals: readonly string[]
  toolchainVersion?: string
}): VerificationAdapter {
  return {
    id: 'hdl-vcd-pilot',
    version: '1.0.0',
    tier: 'tier-1',
    supportedOperations: ['compare', 'inspect-artifact'],
    effectClass: 'artifact-read',
    ownsTarget: (rel) => rel.endsWith('.vcd') || rel.endsWith('.sv') || rel.endsWith('.v'),
    checkPrerequisites: () => ({
      available: true,
      toolchainVersion: options.toolchainVersion ?? 'vcd-reader 1.0',
      missing: [],
    }),
    decodeOutput: ({ planId, projectRoot, scope, inputManifestHash, stdout }): VerificationResult => {
      try {
        const parsed = JSON.parse(stdout) as { baselineVcd?: string; candidateVcd?: string }
        if (typeof parsed.baselineVcd !== 'string' || typeof parsed.candidateVcd !== 'string') {
          throw new Error('Missing baselineVcd or candidateVcd.')
        }
        const diff = findFirstVcdDivergence({
          baseline: parseVcdWaveform(parsed.baselineVcd),
          candidate: parseVcdWaveform(parsed.candidateVcd),
          selectedSignals: options.selectedSignals,
        })

        if (diff.status === 'inconclusive') {
          return Object.freeze({
            schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
            resultId: `vcd-${randomUUID().slice(0, 8)}`,
            planId,
            adapterId: 'hdl-vcd-pilot',
            adapterVersion: '1.0.0',
            toolchainVersion: options.toolchainVersion ?? 'vcd-reader 1.0',
            projectRoot,
            scope,
            inputManifestHash,
            outcome: 'inconclusive',
            freshness: 'fresh',
            claimKind: 'observation',
            parserComplete: false,
            payload: Object.freeze({ kind: 'trace' as const, artifactFormat: 'vcd' }),
            evidenceRefs: Object.freeze([]),
            notice: diff.reason,
          })
        }

        if (diff.status === 'diverged') {
          return Object.freeze({
            schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
            resultId: `vcd-${randomUUID().slice(0, 8)}`,
            planId,
            adapterId: 'hdl-vcd-pilot',
            adapterVersion: '1.0.0',
            toolchainVersion: options.toolchainVersion ?? 'vcd-reader 1.0',
            projectRoot,
            scope,
            inputManifestHash,
            outcome: 'fail',
            freshness: 'fresh',
            claimKind: 'observation',
            parserComplete: true,
            payload: Object.freeze({
              kind: 'trace' as const,
              artifactFormat: 'vcd',
              firstDivergence: Object.freeze({
                cycleOrStep: diff.cycleOrStep,
                signalOrLocation: diff.signal,
                detail: `Expected ${diff.baselineValue}, observed ${diff.candidateValue}`,
              }),
            }),
            evidenceRefs: Object.freeze([]),
          })
        }

        return Object.freeze({
          schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
          resultId: `vcd-${randomUUID().slice(0, 8)}`,
          planId,
          adapterId: 'hdl-vcd-pilot',
          adapterVersion: '1.0.0',
          toolchainVersion: options.toolchainVersion ?? 'vcd-reader 1.0',
          projectRoot,
          scope,
          inputManifestHash,
          outcome: 'pass',
          freshness: 'fresh',
          claimKind: 'observation',
          parserComplete: true,
          payload: Object.freeze({ kind: 'trace' as const, artifactFormat: 'vcd' }),
          evidenceRefs: Object.freeze([]),
        })
      } catch {
        return Object.freeze({
          schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
          resultId: `vcd-${randomUUID().slice(0, 8)}`,
          planId,
          adapterId: 'hdl-vcd-pilot',
          adapterVersion: '1.0.0',
          toolchainVersion: options.toolchainVersion ?? 'vcd-reader 1.0',
          projectRoot,
          scope,
          inputManifestHash,
          outcome: 'inconclusive',
          freshness: 'fresh',
          claimKind: 'observation',
          parserComplete: false,
          payload: Object.freeze({ kind: 'trace' as const, artifactFormat: 'vcd' }),
          evidenceRefs: Object.freeze([]),
          notice: 'Malformed VCD comparison envelope.',
        })
      }
    },
  }
}
