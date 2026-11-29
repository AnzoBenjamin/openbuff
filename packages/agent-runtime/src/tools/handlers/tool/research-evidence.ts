import {
  webArtifactSchema,
  webSourceObservationSchema,
} from '@codebuff/common/tools/params/tool/web-search'

import type { CodebuffToolOutput } from '@codebuff/common/tools/list'
import type {
  WebArtifact,
  WebSourceObservation,
} from '@codebuff/common/tools/params/tool/web-search'

export type WebSearchOutput = CodebuffToolOutput<'web_search'>

type ResearchScope = {
  clientSessionId: string
  userInputId: string
  agentRunId: string
}
export type ResearchMemo = {
  cache: Map<string, { until: number; output: WebSearchOutput; chars: number }>
  cooldowns: Map<string, { until: number; reason: string }>
  sources: Map<string, WebSourceObservation>
  artifacts: Map<string, WebArtifact>
  notes: Set<string>
}
// AgentState is copied between model steps. Key on runtime-issued turn/actor
// identity instead of object identity or page/model-supplied owner fields.
const active = new Map<string, ResearchMemo>()

export function researchMemo(scope: ResearchScope): ResearchMemo {
  const key = JSON.stringify([
    scope.clientSessionId,
    scope.userInputId,
    scope.agentRunId,
  ])
  const memo = active.get(key) ?? {
    cache: new Map(),
    cooldowns: new Map(),
    sources: new Map(),
    artifacts: new Map(),
    notes: new Set(),
  }
  active.delete(key)
  active.set(key, memo)
  if (active.size > 96) active.delete(active.keys().next().value!)
  return memo
}

export function observeResearch(
  memo: ResearchMemo | undefined,
  output: WebSearchOutput,
): WebSearchOutput {
  if (!memo) return output
  const value = output[0]?.value
  if (!value) return output
  if ('source' in value) {
    const source = webSourceObservationSchema.safeParse(value.source)
    if (source.success) {
      memo.sources.set(source.data.sourceId, source.data)
      if (memo.sources.size > 192)
        memo.sources.delete(memo.sources.keys().next().value!)
    }
  }
  if (
    'artifact' in value &&
    'status' in value &&
    (value.status === 'ok' || value.status === 'partial')
  ) {
    const artifact = webArtifactSchema.safeParse(value.artifact)
    if (artifact.success) {
      memo.artifacts.set(artifact.data.path, artifact.data)
      if (memo.artifacts.size > 32)
        memo.artifacts.delete(memo.artifacts.keys().next().value!)
    }
  }
  if (memo.notes.size < 16) {
    if ('fallbackReason' in value && value.fallbackReason)
      memo.notes.add(`Static fallback: ${value.fallbackReason.slice(0, 500)}`)
    if (
      'backend' in value &&
      'status' in value &&
      'errorMessage' in value &&
      value.errorMessage &&
      (value.status === 'blocked' ||
        value.status === 'unavailable' ||
        value.status === 'denied')
    ) {
      memo.notes.add(
        `${value.backend ?? 'research'} ${value.status}: ${value.errorMessage.slice(0, 500)}`,
      )
    }
  }
  return output
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function canonicalUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  try {
    return new URL(value).href
  } catch {
    return
  }
}

/** Validate citation provenance, not semantic entailment of model prose. */
export function groundResearchOutput(
  memo: ResearchMemo,
  output: unknown,
): { value: unknown } | { error: string } {
  if (
    !object(output) ||
    !Array.isArray(output.questions) ||
    !Array.isArray(output.sources) ||
    !Array.isArray(output.skippedQuestions)
  ) {
    return {
      error:
        'Research output must include questions, sources, and skippedQuestions.',
    }
  }
  const byUrl = new Map<string, WebSourceObservation>()
  for (const source of memo.sources.values()) byUrl.set(source.url, source)
  const reported = new Map<string, WebSourceObservation>()
  const questions: unknown[] = []
  const skipped = new Set(output.skippedQuestions)
  for (const question of output.questions) {
    if (!object(question) || !Array.isArray(question.citations))
      return { error: 'Each research question needs a citations array.' }
    if (question.status !== 'answered') skipped.add(question.question)
    const preferred = Array.isArray(question.sourceIds)
      ? new Set(question.sourceIds)
      : new Set()
    const matches = question.citations.map((citation) => {
      const url = canonicalUrl(citation)
      // An older, explicitly named observation may be cited after a refresh.
      for (const id of preferred) {
        const candidate =
          typeof id === 'string' ? memo.sources.get(id) : undefined
        if (candidate && candidate.url === url) return candidate
      }
      return url ? byUrl.get(url) : undefined
    })
    if (
      question.status === 'answered' &&
      (!matches.length || matches.some((source) => !source))
    ) {
      return {
        error:
          'Answered research questions must cite retrieved document text from this run. Search snippets, snapshots, or unobserved URLs are not evidence. Read the source or mark the question failed/skipped.',
      }
    }
    const supported = matches.filter(
      (source): source is WebSourceObservation => source !== undefined,
    )
    for (const source of supported) reported.set(source.sourceId, source)
    questions.push({
      ...question,
      citations: [...new Set(supported.map((source) => source.url))],
      sourceIds: [...new Set(supported.map((source) => source.sourceId))],
    })
  }
  for (const value of output.sources) {
    if (!object(value)) continue
    const url = canonicalUrl(value.url)
    const source = url && byUrl.get(url)
    if (source) reported.set(source.sourceId, source)
  }
  return {
    value: {
      questions,
      sources: [...reported.values()],
      skippedQuestions: [...skipped],
      backendNotes: [...memo.notes],
      ...(memo.artifacts.size
        ? { artifacts: [...memo.artifacts.values()] }
        : {}),
    },
  }
}
