import { useLayoutEffect, useMemo } from 'react'
import { useEvent } from './use-event'
import { getCurrentChatId, getProjectRoot } from '../project-files'
import { useChatStore } from '../state/chat-store'
import { useOutputReaderStore, type ReaderRequest } from '../state/output-reader-store'
import { showClipboardMessage } from '../utils/clipboard'
import { getAttachTarget } from '../utils/codebuff-client'
import { createAnswerCitations } from '../workspace/answer-citations'
import type { WorkspaceFilesPort } from '../workspace/workspace-files'
import type { OutputReaderScreenProps } from '../components/output-reader-screen'

/** A reader overlay uses the existing Chat session's draft, focus and return anchor. */
export function useAnswerCitationReader({ root, chatId, attachment, files, request, blocked, chatFocused, openFile }: {
  root: string; chatId: string; attachment: ReturnType<typeof getAttachTarget>; files?: WorkspaceFilesPort; request: ReaderRequest | null
  blocked(): boolean; chatFocused(): boolean; openFile(location: { path: string; line: number }): boolean
}) {
  const openAnswerCitations = useEvent((messageId?: string, fromPalette = false) => {
    if (blocked() || useOutputReaderStore.getState().request || (!fromPalette && !chatFocused())) return
    const { messages } = useChatStore.getState()
    const message = messageId === undefined ? messages.findLast(item => item.variant === 'ai' && item.isComplete) : messages.find(item => item.id === messageId)
    if (!message || message.variant !== 'ai' || !message.isComplete) { showClipboardMessage('No completed answer to inspect.'); return }
    const result = createAnswerCitations(message, attachment ? undefined : root)
    if (!result.locations.length) { showClipboardMessage('No source citations found in this answer.'); return }
    const isCurrent = () => getCurrentChatId() === chatId && getProjectRoot() === root && getAttachTarget() === attachment &&
      useChatStore.getState().messages.includes(message)
    if (isCurrent()) useOutputReaderStore.getState().open({ document: result.document, citations: { ...result, isCurrent } })
  })
  const citationLink = useMemo(() => ({ root: attachment ? undefined : root, open: openAnswerCitations }), [root, attachment, openAnswerCitations])
  const citations = request?.citations
  useLayoutEffect(() => {
    if (citations && !citations.isCurrent() && useOutputReaderStore.getState().request === request) useOutputReaderStore.getState().close()
  })
  const navigate = useEvent(openFile)
  const citationControls = useMemo<OutputReaderScreenProps['captureControls']>(() => {
    if (!request || !citations) return undefined
    const owns = () => citations.isCurrent() && useOutputReaderStore.getState().request === request && !blocked()
    return {
      context: 'Answer citations', status: files ? 'Enter Preview source · P Open current in Files' : 'Retained reads only · attached host files unavailable',
      openSource: (capture, line, signal, complete) => {
        if (!owns() || capture !== citations.document) return
        void citations.preview(line, files, signal).then(document => {
          if (!signal.aborted && owns()) complete(document)
        }, error => { if (!signal.aborted && owns()) complete(error instanceof Error ? error.message : 'Source unavailable') })
      },
      ...(files && { openCurrentFile: (capture, index) => {
        const target = citations.locations[index]
        if (!owns() || capture !== citations.document || !target || getAttachTarget()) return
        useOutputReaderStore.getState().close()
        if (!navigate({ path: target.path, line: target.line })) useOutputReaderStore.getState().open(request)
      } }),
    }
  }, [citations, request, files, blocked, navigate])
  return { citations, openAnswerCitations, citationLink, citationControls }
}
