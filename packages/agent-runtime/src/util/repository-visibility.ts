import { MemoryTurnContextV2Schema } from '@codebuff/common/types/memory-v2'
import { userMessage } from '@codebuff/common/util/messages'
import { compileActivePlaybooksContext } from '../memory/playbook-context'
import { compileMemoryV2Context } from './memory-v2-context'
import { withSystemTags } from './messages'

import type { AgentRuntimeDeps } from '@codebuff/common/types/contracts/agent-runtime'
import type { RevalidateMessages } from '@codebuff/common/types/contracts/llm'
import type {
  PrepareRepositoryContextRequest,
  RepositoryContextPacket,
} from '@codebuff/common/types/contracts/repository-intelligence'
import type { Message } from '@codebuff/common/types/messages/codebuff-message'
import type { AgentState } from '@codebuff/common/types/session-state'

type Prepare = NonNullable<AgentRuntimeDeps['prepareRepositoryContext']>
type VisibilityBasis =
  | Pick<
      RepositoryContextPacket,
      'visibilityRevision' | 'projectId' | 'queryHash'
    >
  | number
type Context = Pick<
  AgentState,
  | 'repositoryContext'
  | 'memoryV2Context'
  | 'playbookContext'
  | 'playbookApplicability'
>

export function matchesRepositoryActor(
  packet: RepositoryContextPacket,
  request: PrepareRepositoryContextRequest,
) {
  return (
    packet.schemaVersion === 1 &&
    packet.userInputId === request.userInputId &&
    packet.agentType === request.agentType &&
    packet.actor?.runId === request.actor.runId &&
    packet.actor.rootRunId === request.actor.rootRunId &&
    packet.actor.agentId === request.actor.agentId
  )
}

export function packetKnowledge(packet: RepositoryContextPacket) {
  const knowledge = MemoryTurnContextV2Schema.safeParse(packet.knowledge)
  return knowledge.success &&
    knowledge.data.userInputId === packet.userInputId.slice(0, 128) &&
    knowledge.data.result.projectId === packet.projectId &&
    !knowledge.data.result.historicalContext.length
    ? knowledge.data
    : undefined
}

/** A numeric basis represents coordinator-only recall with discovery disabled. */
export function repositoryVisibility(
  prepare: Prepare,
  request: PrepareRepositoryContextRequest,
  basis: VisibilityBasis,
) {
  let revision = typeof basis === 'number' ? basis : basis.visibilityRevision
  if (revision === undefined) return undefined
  const readRevision = () => prepare({ ...request, visibilityOnly: true })
  // Keep the captured revision outside mutable or restored agent state. Return
  // undefined for reuse, null for withholding, or a newly attested packet.
  return async (
    signal: AbortSignal,
  ): Promise<RepositoryContextPacket | null | undefined> => {
    if (revision === undefined) return undefined
    signal.throwIfAborted()
    try {
      const current = await readRevision()
      signal.throwIfAborted()
      if (
        typeof current === 'number' &&
        Number.isSafeInteger(current) &&
        current >= 0
      ) {
        if (current === revision) return undefined
        if (typeof basis !== 'number') {
          const fresh = await prepare(request)
          signal.throwIfAborted()
          // The repository could change again during source attestation.
          if (
            fresh &&
            typeof fresh !== 'number' &&
            matchesRepositoryActor(fresh, request) &&
            fresh.projectId === basis.projectId &&
            fresh.queryHash === basis.queryHash &&
            fresh.visibilityRevision === current &&
            (await readRevision()) === current
          ) {
            signal.throwIfAborted()
            revision = current
            return fresh
          }
        }
      }
    } catch {
      signal.throwIfAborted()
    }
    signal.throwIfAborted()
    revision = undefined
    return null
  }
}

function band(tag: string, text?: string): Message | undefined {
  if (!text) return undefined
  return userMessage({
    content: withSystemTags(text),
    tags: [tag],
    timeToLive: 'agentStep',
    keepDuringTruncation: true,
  })
}

export function repositoryBands(
  context: Context,
  agentType: string,
  archiveReferenceContext?: string,
) {
  const { repositoryContext: packet, memoryV2Context: knowledge } = context
  const briefing = knowledge
    ? (packet?.sourceBriefing ?? packet?.briefing)
    : packet?.briefing
  const procedures = compileActivePlaybooksContext(
    context.playbookContext ?? [],
    {
      applicability: {
        ...context.playbookApplicability,
        actorAgentType: agentType,
      },
    },
  )
  return {
    REPOSITORY_CONTEXT: band(
      'REPOSITORY_CONTEXT',
      [briefing, archiveReferenceContext].filter(Boolean).join('\n\n'),
    ),
    MEMORY_V2_CONTEXT: band(
      'MEMORY_V2_CONTEXT',
      knowledge && compileMemoryV2Context(knowledge),
    ),
    ACTIVE_PLAYBOOKS_CONTEXT: band('ACTIVE_PLAYBOOKS_CONTEXT', procedures),
  }
}

/** Only replace slots already in this model view. Keep projected read references,
 * steering, tools and recovery instructions exactly as admitted by the runtime. */
export function replaceRepositoryBands(
  messages: Message[],
  bands: ReturnType<typeof repositoryBands>,
): Message[] {
  return messages.flatMap((message) => {
    const tag = message.tags?.find((value): value is keyof typeof bands =>
      Object.hasOwn(bands, value),
    )
    if (!tag) return [message]
    const replacement = bands[tag]
    return replacement ? [replacement] : []
  })
}

/** The bridge transports data only. Bind the retry check to the original
 * parent-authorized preparation, never to a callback supplied on the wire. */
export function supervisedRevalidation(
  prepare: Prepare,
  request: PrepareRepositoryContextRequest,
  basis: VisibilityBasis,
  onRefresh: (packet: RepositoryContextPacket | null) => void,
): RevalidateMessages | undefined {
  const revalidate = repositoryVisibility(prepare, request, basis)
  if (!revalidate) return undefined
  return async (messages, signal) => {
    const packet = await revalidate(signal)
    if (packet === undefined) return messages
    onRefresh(packet)
    const context: Context = packet
      ? {
          repositoryContext: packet,
          memoryV2Context: packetKnowledge(packet),
          playbookContext: packet.reasons.includes('procedure-load-failed')
            ? []
            : packet.playbooks,
          playbookApplicability: packet.applicability,
        }
      : {}
    return replaceRepositoryBands(
      messages,
      repositoryBands(context, request.agentType),
    )
  }
}
