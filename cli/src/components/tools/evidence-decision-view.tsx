import type { ClaimDecisionInput } from '@codebuff/common/types/evidence-graph'
import { createEvidenceDecisionService } from '@openbuff/sdk'
import { useTheme } from '../../hooks/use-theme'

export function projectEvidenceDecisionTui(input: ClaimDecisionInput) {
  const { authority, ...request } = input
  const projection = createEvidenceDecisionService({ authority }).project(
    request,
  )
  return Object.freeze(projection)
}

/** Read-only TUI. The verifier is supplied by the host, never by tool-result JSON. */
export function EvidenceDecisionTui(input: ClaimDecisionInput) {
  const theme = useTheme()
  const projection = projectEvidenceDecisionTui(input)
  const node = projection.decision
  const count = projection.trail?.records.length ?? 0
  return (
    <box style={{ flexDirection: 'column', width: '100%', minWidth: 0 }}>
      <text>
        <span fg={theme.foreground}>{projection.eligibility}</span>
        <span
          fg={theme.muted}
        >{` ${projection.evidenceKind ?? 'invalid evidence'}`}</span>
      </text>
      <text>{`execution: ${projection.executionStatus ?? 'unavailable'} · property: ${projection.propertyVerdict}`}</text>
      {projection.reasons.length > 0 ? (
        <text
          style={{ wrapMode: 'word' }}
        >{`reasons: ${projection.reasons.join(', ')}`}</text>
      ) : null}
      <text
        fg={theme.muted}
      >{`${node?.data.witnessIds.length ?? 0} witness(es) · ${count} linked evidence record(s)`}</text>
    </box>
  )
}
