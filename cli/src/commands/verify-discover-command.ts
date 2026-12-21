import type { VerificationTargetOperation } from '@codebuff/common/util/verification-targets'
import type { LocalVerificationDiscovery } from '@openbuff/sdk'

export type VerifyDiscoverArgs = Readonly<{
  targetPath: string
  operation: VerificationTargetOperation
  cwd?: string
  json: boolean
}>

const exitCodes = { selected: 0, unavailable: 2, ambiguous: 3, invalid: 4 } as const

export async function runVerifyDiscoverCommand(args: VerifyDiscoverArgs, deps: {
  write?: (value: string) => void
  discover?: typeof import('@openbuff/sdk').discoverLocalVerificationTarget
} = {}): Promise<number> {
  const discover = deps.discover ?? (await import('@openbuff/sdk')).discoverLocalVerificationTarget
  const result: LocalVerificationDiscovery = await discover({
    targetPath: args.targetPath,
    operation: args.operation,
    projectRoot: args.cwd ?? process.cwd(),
  })
  const report = result.ok ? result.report : undefined
  const status = !result.ok ? result.status : report?.status === 'selected' ? 'selected'
    : report?.status === 'ambiguous-owner' ? 'ambiguous'
    : report?.status === 'invalid-input' ? 'invalid' : 'unavailable'
  // Emit registered identifiers and bounded discovery metadata, not manifest
  // text, scripts, or adapter command suggestions.
  const response = {
    schemaVersion: 1,
    operation: args.operation,
    status,
    discoveryStatus: report?.status,
    targetPath: args.targetPath,
    descriptorId: report?.descriptor?.id,
    root: report?.root,
    manifest: report?.manifest,
    owners: report?.owners ?? [],
    lockfiles: report?.lockfiles ?? [],
    requirements: report?.descriptor?.prerequisites.map(({ tool, displayName, minVersion }) => ({ tool, displayName, ...(minVersion ? { minVersion } : {}) })) ?? [],
    tools: report?.tools.map(({ tool, status }) => ({ tool, status })) ?? [],
    reason: result.ok ? report?.unsupportedReason : result.reason,
    coverage: 'discovery-only',
    executed: false,
  } as const
  const shown = (value: string) => JSON.stringify(value.replace(/\p{Cf}/gu, '\uFFFD'))
  const output = args.json ? JSON.stringify(response) : [
    `Verification discovery: ${status}`,
    `Target: ${shown(args.targetPath)} (${args.operation})`,
    ...(response.descriptorId ? [`Descriptor: ${response.descriptorId}`] : []),
    ...(response.root !== undefined ? [`Owner: ${shown(response.root || '.')}`] : []),
    ...(response.requirements.length ? [`Requirements: ${response.requirements.map(item => `${item.displayName}${item.minVersion ? ` >= ${item.minVersion}` : ''}`).join(', ')}`] : []),
    ...(status === 'ambiguous' ? response.owners.map(owner => `  ${owner.descriptorId} at ${shown(owner.root || '.')}`) : []),
    ...(response.reason ? [response.reason] : []),
    'Discovery only. No tools or project commands ran.',
  ].join('\n')
  ;(deps.write ?? ((text) => process.stdout.write(text)))(`${output}\n`)
  return exitCodes[status]
}
