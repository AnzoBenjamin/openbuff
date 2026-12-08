import { createTextDocument } from '../utils/output-document'

import type { WorkspaceReviewNote } from './workspace-review'
import type { WorkspaceReviewRunLink } from './workspace-review-run-links'

export function workspaceReviewRunEvidenceDocument(note: WorkspaceReviewNote, links: readonly WorkspaceReviewRunLink[]) {
  const limit = 128 * 1024
  const facts = [`Original capture ${note.revision}`, `Note ${note.id}`, `Path ${note.path}`, '',
    'These are observed facts about the submitted turn. They do not prove that a mutation addressed the note or remains current.', '']
  if (!links.length) facts.push('No linked local submission is available for this note and revision.')
  let clipped = false
  for (const link of links) {
    if (link.noteId !== note.id || link.revision !== note.revision) continue
    const item = [`Submitted ${new Date(link.submittedAt).toISOString()}`, `Conversation: ${link.chatId}`,
      `User message: ${link.userMessageId}`, `Assistant turn: ${link.aiMessageId}`,
      link.kind === 'run' ? `Registered run: ${link.runId}` : 'Registered run: not observed',
      link.terminalOutcome ? `Run termination: ${link.terminalOutcome.termination}${link.terminalOutcome.causeCode ? ` (${link.terminalOutcome.causeCode})` : ''}` : 'Run termination: not observed',
      link.kind === 'run' && link.verifiedAcceptance ? `Verified task acceptance: ${link.verifiedAcceptance.status} (${link.verifiedAcceptance.oracle})` : 'Verified task acceptance: not observed']
    if (link.kind === 'run') {
      if (!link.receipts.length) item.push('Mutation receipts: none observed, not proof of no changes.')
      for (const receipt of link.receipts) {
        item.push(`Mutation ${receipt.receiptId ?? '(no receipt ID)'} · ${receipt.toolName} · call ${receipt.callId} · operation ${receipt.operationId}`,
          `Workspace ${receipt.workspaceSnapshotId} · revision ${receipt.workspaceRevision}`)
        for (const action of receipt.actions) item.push(`  ${action.action} ${JSON.stringify(action.path)}${action.destinationPath ? ` → ${JSON.stringify(action.destinationPath)}` : ''}: ${action.beforeHash ?? 'absent'} → ${action.afterHash ?? 'absent'}`)
      }
      if (link.receiptsTruncated) item.push('Some mutation evidence was not retained.')
    }
    if (Buffer.byteLength([...facts, ...item].join('\n')) > limit) { clipped = true; break }
    facts.push(...item, '')
  }
  if (clipped) facts.push('Additional submissions exceeded this reader’s display limit.')
  return createTextDocument({ id: `review-runs:${note.id}:${note.revision}`, title: 'Review request run evidence',
    text: facts.join('\n'), availability: clipped ? 'limited' : 'retained' })
}
