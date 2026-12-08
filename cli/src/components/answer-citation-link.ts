import { createContext } from 'react'

/** Optional when rendering an isolated transcript. Never opens an OS handler. */
export const AnswerCitationLink = createContext<{ root?: string; open(messageId: string): void } | null>(null)
