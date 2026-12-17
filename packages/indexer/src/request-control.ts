import { randomUUID } from 'node:crypto'

export interface NativeRequestControl {
  signal?: AbortSignal
  /** One absolute deadline includes connection setup, queueing and execution. */
  deadlineMs?: number
}

export function requestAbortError(control: NativeRequestControl): Error {
  return control.signal?.reason instanceof Error
    ? control.signal.reason
    : Object.assign(new Error('Repository request cancelled'), {
        name: 'AbortError',
      })
}

/** Stops this waiter, never a shared connection or another caller's work. */
export async function controlledRequest<T>(
  operation: Promise<T>,
  control: NativeRequestControl = {},
  cancel?: () => void,
): Promise<T> {
  if (control.signal?.aborted) {
    void operation.catch(() => {})
    cancel?.()
    throw requestAbortError(control)
  }
  const remaining =
    control.deadlineMs === undefined
      ? undefined
      : control.deadlineMs - Date.now()
  if (remaining !== undefined && remaining <= 0) {
    void operation.catch(() => {})
    cancel?.()
    throw Object.assign(new Error('Repository request deadline exceeded'), {
      name: 'TimeoutError',
    })
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let abort: (() => void) | undefined
  const stopped = new Promise<never>((_, reject) => {
    const stop = (error: Error) => {
      cancel?.()
      reject(error)
    }
    abort = () => stop(requestAbortError(control))
    control.signal?.addEventListener('abort', abort, { once: true })
    if (control.signal?.aborted) abort()
    if (remaining !== undefined)
      timer = setTimeout(
        () =>
          stop(
            Object.assign(new Error('Repository request deadline exceeded'), {
              name: 'TimeoutError',
            }),
          ),
        remaining,
      )
  })
  try {
    return await Promise.race([operation, stopped])
  } finally {
    if (timer) clearTimeout(timer)
    if (abort) control.signal?.removeEventListener('abort', abort)
  }
}

export function nativeRequestFields(control?: NativeRequestControl) {
  return {
    requestId: randomUUID(),
    ...(control?.deadlineMs === undefined
      ? {}
      : { deadlineMs: control.deadlineMs }),
  }
}
