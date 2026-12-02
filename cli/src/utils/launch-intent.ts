export type LaunchIntent = ReturnType<typeof createLaunchIntent>
export type LandingView = 'chat' | 'workspace'

export function resolveInteractiveLaunchDefaults(options: {
  initialPrompt: string | null
  continueChat: boolean
  attached: boolean
  customMode: boolean
  landingView?: LandingView
}) {
  const idleLocal =
    options.initialPrompt === null && !options.continueChat &&
    !options.attached && !options.customMode
  return {
    resumeRecent: idleLocal,
    // Chat is the fallback, including when no profile preference was loaded.
    workspaceLanding: idleLocal && options.landingView === 'workspace',
  }
}

export function createLaunchIntent(
  prompt: string | null,
  enabled: boolean,
  id?: string,
  defaults?: ReturnType<typeof resolveInteractiveLaunchDefaults>,
) {
  let pendingPrompt = prompt
  let continuation = { enabled, id }
  let resumeRecent = defaults?.resumeRecent ?? false
  let workspaceLanding = defaults?.workspaceLanding ?? false
  return {
    peekPrompt: () => pendingPrompt,
    claimPrompt: (expected: string) => {
      if (pendingPrompt !== expected) return false
      pendingPrompt = null
      return true
    },
    peekContinuation: () => continuation,
    consumeContinuation: () => {
      continuation = { enabled: false, id: undefined }
    },
    claimRecentChat: () => {
      const claimed = resumeRecent
      resumeRecent = false
      return claimed
    },
    claimWorkspaceLanding: () => {
      const claimed = workspaceLanding
      workspaceLanding = false
      return claimed
    },
    discard: () => {
      pendingPrompt = null
      continuation = { enabled: false, id: undefined }
      resumeRecent = workspaceLanding = false
    },
  }
}
