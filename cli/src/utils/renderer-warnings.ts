import type { CliRenderer } from '@opentui/core'

/** Keep runtime diagnostics out of both stderr and OpenTUI's console overlay. */
export function routeRendererWarnings(
  renderer: CliRenderer,
  report: (warning: Error) => void,
) {
  // Bun installs onWarning on startup. OpenTUI 0.9 adds its own bound
  // console.warn listener during renderer creation, with no public opt-out.
  // Match only these two sinks so other process observers keep working.
  const listeners = process.listeners('warning')
  const runtime = listeners.find((listener) => listener.name === 'onWarning')
  const overlay = Reflect.get(renderer, 'warningHandler')
  if (runtime) process.off('warning', runtime)
  if (listeners.includes(overlay)) process.off('warning', overlay)

  const capture = (warning: Error) => {
    try {
      report(warning)
    } catch {
      // A logging failure must never interrupt input or write to the terminal.
    }
  }
  process.on('warning', capture)
  renderer.once('destroy', () => {
    process.off('warning', capture)
    if (runtime) process.prependListener('warning', runtime)
  })
}
