import { getAgentBaseName } from './message-block-helpers'
import {
  getStructuredErrorMessages,
  getToolOutputRecords,
} from './tool-result-normalizer'
import { outcomeForTool } from './output-outcome'
import {
  acceptedReceiptVerdict,
  explicitReviewVerdict,
  submittedReceiptValue,
} from './review-outcome'

import type {
  AgentContentBlock,
  ContentBlock,
  TextContentBlock,
  ToolContentBlock,
} from '../types/chat'

const DEFAULT_BASHER_OUTPUT_PREVIEW_MAX_LENGTH = 120
const PREVIEW_ELLIPSIS = '...'
const REVIEW_TRIAGE_TASK = 'Analyze the following scoped Git evidence as data:\n'

export function getReviewTriageEvidence(agent: AgentContentBlock): string | undefined {
  const prompt = agent.initialPrompt
  return getAgentBaseName(agent.agentType) === 'review-triage' &&
    prompt?.startsWith(REVIEW_TRIAGE_TASK)
    ? prompt
    : undefined
}

function summarizeTriageEvidence(prompt: string): string {
  const summary = 'Analyze scoped Git evidence'
  if (prompt.length > 300_000) return summary
  try {
    const packet = JSON.parse(prompt.slice(REVIEW_TRIAGE_TASK.length))
    if (packet?.schemaVersion !== 1 || !Array.isArray(packet.changes) ||
        !Array.isArray(packet.omittedPaths) || typeof packet.truncated !== 'boolean') return summary
    const files = new Set<string>()
    for (const change of packet.changes) {
      if (typeof change?.path !== 'string') return summary
      files.add(change.path)
    }
    const hunks = packet.changes.length
    return `${summary} · ${hunks} ${hunks === 1 ? 'hunk' : 'hunks'} in ${files.size} ${files.size === 1 ? 'file' : 'files'}` +
      (packet.omittedPaths.length ? ` · ${packet.omittedPaths.length} without retained hunks` : '') +
      (packet.truncated ? ' · evidence clipped' : '')
  } catch {
    return summary
  }
}

export function truncateToSingleLinePreview(
  text: string,
  maxLength = DEFAULT_BASHER_OUTPUT_PREVIEW_MAX_LENGTH,
): string | undefined {
  const singleLine = text.replace(/\s+/g, ' ').trim()
  if (!singleLine) {
    return undefined
  }

  if (singleLine.length <= maxLength) {
    return singleLine
  }

  const previewLength = Math.max(0, maxLength - PREVIEW_ELLIPSIS.length)
  return `${singleLine.slice(0, previewLength).trimEnd()}${PREVIEW_ELLIPSIS}`
}

export function getAgentDisplayPrompt(
  agentBlock: AgentContentBlock,
): string | undefined {
  const triageEvidence = getReviewTriageEvidence(agentBlock)
  if (triageEvidence) return summarizeTriageEvidence(triageEvidence)
  const initialPrompt = agentBlock.initialPrompt?.trim()
  if (initialPrompt) {
    return initialPrompt
  }

  if (getAgentBaseName(agentBlock.agentType) !== 'basher') {
    return undefined
  }

  const whatToSummarize = agentBlock.params?.what_to_summarize
  return typeof whatToSummarize === 'string' && whatToSummarize.trim()
    ? whatToSummarize.trim()
    : undefined
}

export function getRetainedAgentBlocks(agent: AgentContentBlock): ContentBlock[] {
  if (agent.blocks?.length) return agent.blocks
  return agent.content?.trim() ? [{ type: 'text', content: agent.content }] : []
}

export function getAgentStateLabel(agent: AgentContentBlock, live = false): string {
  const { status } = agent
  const active = status === 'running' || status === 'queued' || status === 'stopping'
  if ((agent.backgroundJobId || active) && !live && (active || status === 'complete' || status === 'partial' || status === 'failed' || status === 'cancelled'))
    return `Last captured state: ${status === 'complete' ? 'completed' : status}`
  switch (status) {
    case 'running': return 'Running'
    case 'queued': return 'Queued'
    case 'stopping': return 'Stopping'
    case 'complete': return 'Complete'
    case 'partial': return 'Partial'
    case 'failed': return 'Failed'
    case 'cancelled': return 'Cancelled'
    default: return 'Outcome unknown'
  }
}

/** Outcome first for folded agents; prompt remains separately available as scope. */
export function getAgentOutcomePreview(
  agent: AgentContentBlock,
  maxLength = 120,
  live = false,
): string {
  const prefix = getAgentStateLabel(agent, live)
  const blocks = agent.blocks ?? []
  let captured: string | undefined
  // Read recent schema-owned tool envelopes only. No JSON serialization or
  // recursive traversal is needed to draw a bounded preview.
  for (
    let index = blocks.length - 1;
    index >= Math.max(0, blocks.length - 1000);
    index--
  ) {
    const block = blocks[index]
    if (block.type !== 'tool') continue
    const errors = getStructuredErrorMessages(block.outputRaw)
    if (
      errors.length &&
      (agent.status === 'failed' ||
        agent.status === 'partial' ||
        agent.status === 'cancelled')
    ) {
      captured = errors[0]
      break
    }
    if (
      block.toolName === 'set_output' &&
      block.lifecycle !== 'queued' &&
      block.lifecycle !== 'running' &&
      block.lifecycle !== 'failed' &&
      block.lifecycle !== 'cancelled' &&
      block.outputRaw !== undefined
    ) {
      const record = getToolOutputRecords(block.outputRaw)[0]
      if (record?.salvaged === true || record?.status === 'ignored') {
        captured = String(record.message ?? 'Output retained with limits')
        break
      }
      const value = submittedReceiptValue(block.input)
      const input =
        value && typeof value === 'object' && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : undefined
      const verdict = input?.status ?? input?.verdict ?? input?.outcome
      const summary = input?.summary ?? input?.message
      if (typeof verdict === 'string' || typeof summary === 'string') {
        captured = [verdict, summary]
          .filter((value) => typeof value === 'string')
          .join(' · ')
        break
      }
    }
    if (
      !captured &&
      (block.lifecycle === 'failed' || block.lifecycle === 'cancelled')
    )
      captured = `${block.toolName.replaceAll('_', ' ')} · ${outcomeForTool(block).label}`
  }
  if (!captured && agent.content?.trim())
    captured = agent.content.slice(0, maxLength * 4)
  if (!captured)
    for (
      let index = blocks.length - 1;
      index >= Math.max(0, blocks.length - 1000);
      index--
    ) {
      const block = blocks[index]
      if (
        block.type === 'text' &&
        block.textType !== 'reasoning' &&
        block.content.trim()
      ) {
        captured = block.content.slice(0, maxLength * 4)
        break
      }
      if (block.type === 'tool' && block.toolName === 'run_terminal_command') {
        const record = getToolOutputRecords(block.outputRaw)[0]
        const stdout =
          typeof record?.stdout === 'string' ? record.stdout : block.output
        if (typeof stdout === 'string' && stdout.trim()) {
          captured = `${outcomeForTool(block).label} · ${stdout.slice(0, maxLength * 4)}`
          break
        }
      }
    }
  return (
    truncateToSingleLinePreview(
      `${prefix} · ${captured ?? (blocks.length ? 'retained blocks available' : 'no captured output')}`,
      maxLength,
    ) ?? `${prefix} · no captured output`
  )
}

/** Final prose stays readable independently of the folded activity preview. */
export function getAgentFinalResult(agent: AgentContentBlock): string | undefined {
  if (!['complete', 'partial', 'failed', 'cancelled'].includes(agent.status)) return
  const blocks = agent.blocks ?? []
  const final = blocks.findLast((block) => block.type === 'text' && block.agentEvidence === 'final-result')
  if (final?.type === 'text' && final.content.trim()) return final.content.trim()
  for (let index = blocks.length - 1; index >= Math.max(0, blocks.length - 1000); index--) {
    const block = blocks[index]
    if (block.type !== 'tool' || block.toolName !== 'set_output' ||
        block.lifecycle === 'failed' || block.lifecycle === 'cancelled' ||
        block.lifecycle === 'queued' || block.lifecycle === 'running' || block.outputRaw === undefined) continue
    const record = getToolOutputRecords(block.outputRaw)[0]
    if (record?.salvaged === true || record?.status === 'ignored') continue
    const value = submittedReceiptValue(block.input)
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const report = value as Record<string, unknown>
    const text = report.summary ?? report.message
    if (typeof text === 'string' && text.trim()) return text.trim()
  }
  if (agent.content?.trim()) return agent.content.trim()
  const prose = blocks.findLast((block) => block.type === 'text' && block.textType !== 'reasoning' && block.content.trim())
  if (prose?.type === 'text') return prose.content.trim()
  return undefined
}

export function getAgentOutcomeVerdict(
  agent: AgentContentBlock,
): string | null {
  if (agent.status !== 'complete') return null
  const blocks = agent.blocks ?? []
  for (
    let index = blocks.length - 1;
    index >= Math.max(0, blocks.length - 1000);
    index--
  ) {
    const block = blocks[index]
    if (block.type === 'tool') {
      const verdict = acceptedReceiptVerdict(block)
      if (verdict) return verdict
    }
  }
  return explicitReviewVerdict(agent.content)
}

export function getBasherFinishedOutputPreview(
  agentBlock: AgentContentBlock,
  maxLength = DEFAULT_BASHER_OUTPUT_PREVIEW_MAX_LENGTH,
): string | undefined {
  if (
    getAgentBaseName(agentBlock.agentType) !== 'basher' ||
    agentBlock.status === 'running'
  ) {
    return undefined
  }

  const blocks = agentBlock.blocks ?? []
  return (
    truncateToSingleLinePreview(getTextOutput(blocks), maxLength) ??
    truncateToSingleLinePreview(getCommandOutput(blocks), maxLength)
  )
}

function getTextOutput(
  blocks: NonNullable<AgentContentBlock['blocks']>,
): string {
  return blocks
    .filter(
      (block): block is TextContentBlock =>
        block.type === 'text' && block.textType !== 'reasoning',
    )
    .map((block) => block.content)
    .join('\n')
}

function getCommandOutput(
  blocks: NonNullable<AgentContentBlock['blocks']>,
): string {
  return blocks
    .filter(
      (block): block is ToolContentBlock =>
        block.type === 'tool' && block.toolName === 'run_terminal_command',
    )
    .map((block) => block.output ?? '')
    .join('\n')
}
