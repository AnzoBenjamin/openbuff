import type { CodebuffToolHandlerFunction } from '../handler-function-type'
import type { PresentRenderUI } from '@codebuff/common/types/contracts/agent-runtime'
import type { PrintModeToolCall } from '@codebuff/common/types/print-mode'

// Copied by in-process event forwarding, never by JSON or replay. The SDK
// strips this host-only capability before sending the ordinary tool_call event.
export const pendingRenderUIDelivery = Symbol('pendingRenderUIDelivery')
const RENDER_UI_ACK_TIMEOUT_MS = 1_000

export type RenderUICallWithDelivery = PrintModeToolCall & {
  [pendingRenderUIDelivery]: ReturnType<typeof beginRenderUIDelivery>['offer']
}

export function beginRenderUIDelivery(signal: AbortSignal) {
  const deadline = performance.now() + RENDER_UI_ACK_TIMEOUT_MS
  let settled = false
  let offered = false
  let resolve!: (rendered: boolean) => void
  const acknowledgement = new Promise<boolean>((done) => { resolve = done })

  const finish = (rendered: boolean) => {
    if (settled) return false
    settled = true
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
    resolve(rendered)
    return true
  }
  const cancel = () => { finish(false) }
  const timer = setTimeout(cancel, RENDER_UI_ACK_TIMEOUT_MS)
  signal.addEventListener('abort', cancel, { once: true })
  if (signal.aborted) cancel()

  return {
    acknowledgement,
    offer(present: PresentRenderUI | undefined, call: PrintModeToolCall) {
      if (settled || offered) return
      offered = true
      if (!present || signal.aborted || performance.now() >= deadline) {
        cancel()
        return
      }
      try {
        void Promise.resolve(present({
          call,
          acknowledge: () => !signal.aborted && performance.now() < deadline && finish(true),
        })).catch(cancel)
      } catch {
        cancel()
      }
    },
  }
}

export const handleRenderUI: CodebuffToolHandlerFunction<'render_ui'> = async ({
  previousToolCallFinished,
  renderUIAcknowledgement,
  signal,
}) => {
  await previousToolCallFinished
  const rendered = await renderUIAcknowledgement
  signal.throwIfAborted()
  return {
    output: [
      {
        type: 'json',
        value: rendered
          ? { status: 'rendered', message: 'The interactive host confirmed mounting the button.' }
          : { status: 'not_rendered', message: 'No interactive host confirmed rendering the widget.' },
      },
    ],
  }
}
