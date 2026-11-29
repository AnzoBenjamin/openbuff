import {
  getToolOutputRecords,
  hasMultipartError,
} from './tool-result-normalizer'

import type { ChatMessage } from '../types/chat'

export type ActiveTodoList = {
  totalCount: number
  completedCount: number
  pendingTasks: readonly string[]
}

type TodoItem = { task: string; completed: boolean }

function isTodoList(value: unknown): value is TodoItem[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        item !== null &&
        typeof item === 'object' &&
        typeof item.task === 'string' &&
        typeof item.completed === 'boolean',
    )
  )
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function readTodoResult(output: unknown): ActiveTodoList | null | undefined {
  for (const { currentTodos, todoSummary } of getToolOutputRecords(output)) {
    if (!isTodoList(currentTodos)) continue
    // An explicit empty snapshot clears the list; a missing snapshot does not.
    if (currentTodos.length === 0) return null

    const pending = currentTodos.filter(({ completed }) => !completed)
    const completedCount = currentTodos.length - pending.length
    const pendingTasks = pending.map(({ task }) => task)
    if (todoSummary && typeof todoSummary === 'object') {
      const {
        totalCount,
        completedCount: completed,
        remainingTodos,
      } = todoSummary as Record<string, unknown>
      // The handler caps currentTodos at 20. Its summary still counts the
      // full list and can preview pending tasks beyond that first page.
      if (
        isCount(totalCount) &&
        totalCount > currentTodos.length &&
        isCount(completed) &&
        completed >= completedCount &&
        totalCount - completed >= pendingTasks.length
      ) {
        const hasRemainingPreview =
          isTodoList(remainingTodos) &&
          remainingTodos.length <= totalCount - completed &&
          remainingTodos.every((todo) => !todo.completed) &&
          pendingTasks.every((task, i) => remainingTodos[i]?.task === task)
        return {
          totalCount,
          completedCount: completed,
          pendingTasks: hasRemainingPreview
            ? remainingTodos.map(({ task }) => task)
            : pendingTasks,
        }
      }
    }
    return { totalCount: currentTodos.length, completedCount, pendingTasks }
  }
  return undefined
}

/** Rebuild the current main-agent checklist from live or restored chat history. */
export function getActiveTodoList(
  messages: readonly ChatMessage[],
): ActiveTodoList | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.variant !== 'ai' || message.parentId || !message.blocks)
      continue
    // Do not descend into child-agent blocks: those can have separate lists.
    for (let j = message.blocks.length - 1; j >= 0; j--) {
      const block = message.blocks[j]
      if (
        block.type !== 'tool' ||
        block.toolName !== 'write_todos' ||
        block.lifecycle !== 'succeeded' ||
        hasMultipartError(block.outputRaw)
      )
        continue
      const list = readTodoResult(block.outputRaw)
      if (list !== undefined) return list
    }
  }
  return null
}
