import type { EditorRecoverySnapshot } from './editor-persistence'

export type EditorTrackedState = EditorRecoverySnapshot & { dirty: boolean }
export interface EditorRegistration {
  snapshot(): EditorTrackedState
  save(): Promise<boolean>
}
export interface EditorLifecyclePersistence {
  initializeRecovery(): Promise<void>
  enqueueRecovery(state: EditorTrackedState): void
  flushRecovery(): Promise<void>
  listRecovery(): Promise<EditorRecoverySnapshot[]>
}
export interface EditorLifecycleView {
  label?: string
  paths: readonly string[]
  recovered: readonly EditorRecoverySnapshot[]
  busy: boolean
  error?: string
}

/** Recovery contains data only. Continuations are live user actions, never persisted. */
export class EditorLifecycle {
  readonly ready: Promise<void>
  private registrations = new Map<string, EditorRegistration>()
  private states = new Map<string, EditorTrackedState>()
  private listeners = new Set<() => void>()
  private transition?: { label: string; proceed: () => unknown; paths?: readonly string[] }
  private approved = false
  private view: EditorLifecycleView = { paths: [], recovered: [], busy: false }
  constructor(private readonly persistence: EditorLifecyclePersistence) {
    this.ready = persistence.initializeRecovery().then(async () => {
      this.publish({ recovered: await persistence.listRecovery() })
    }).catch(error => { this.publish({ error: String(error) }); throw error })
    void this.ready.catch(() => {})
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  getSnapshot = () => this.view
  private publish(update: Partial<EditorLifecycleView>) {
    this.view = { ...this.view, ...update }
    for (const listener of this.listeners) listener()
  }
  register(path: string, callbacks: EditorRegistration): () => void {
    this.registrations.set(path, callbacks)
    return () => { if (this.registrations.get(path) === callbacks) this.registrations.delete(path) }
  }
  track(state: EditorTrackedState): void {
    // Retain failed bytes in the live owner as well as the queue. The caller
    // disables editing on a throw; no transition may forget this dirty path.
    this.states.set(state.path, { ...state })
    try { this.persistence.enqueueRecovery(state) }
    catch (error) { this.publish({ error: `Recovery failed; edits retained in memory: ${String(error)}` }); throw error }
  }
  flush = async (): Promise<void> => {
    // A host without recovery capability can still browse and exit cleanly.
    // Failed or pending tracked edits must continue to block a lossy teardown.
    if (!this.states.size && !this.hasDirty()) return
    await this.ready
    for (const [path, registration] of this.registrations) {
      const snapshot = registration.snapshot()
      // A clean reopened tab may only be offering a kept draft. No new local
      // transaction owns that draft until restore/edit/save explicitly tracks it.
      if (snapshot.dirty || this.states.has(path)) this.track(snapshot)
    }
    await this.persistence.flushRecovery()
  }
  listRecovery = async () => { await this.ready; return this.persistence.listRecovery() }
  hasDirty = () => [...this.states.values()].some(state => state.dirty) ||
    [...this.registrations.values()].some(registration => registration.snapshot().dirty)
  request(label: string, proceed: () => unknown, paths?: readonly string[]): boolean {
    if (this.approved) { proceed(); return true }
    if (this.transition) return false
    const dirty = new Set([...this.states.values()].filter(state => state.dirty).map(state => state.path))
    for (const [path, registration] of this.registrations) if (registration.snapshot().dirty) dirty.add(path)
    const targets = [...dirty].filter(path => !paths || paths.includes(path))
    if (!targets.length) { proceed(); return true }
    this.transition = { label, proceed, paths }
    this.publish({ label, paths: targets, error: undefined })
    return false
  }
  choose = async (choice: 'save' | 'keep' | 'cancel'): Promise<void> => {
    if (!this.transition || this.view.busy) return
    if (choice === 'cancel') { this.transition = undefined; this.publish({ label: undefined, paths: [], error: undefined }); return }
    const transition = this.transition
    this.publish({ busy: true, error: undefined })
    try {
      await this.flush()
      if (choice === 'save') {
        for (const path of this.view.paths) {
          const registration = this.registrations.get(path)
          if (!registration || !(await registration.save()) || registration.snapshot().dirty)
            throw new Error(`Could not save ${path}; resolve its conflict or keep recovery`)
          this.track(registration.snapshot())
        }
        await this.persistence.flushRecovery()
      }
      // Keep commits snapshots before releasing the live owner. A future restart
      // lists these bytes; it never executes this continuation.
      if (choice === 'keep') for (const path of this.view.paths) this.states.delete(path)
      this.approved = true
      this.transition = undefined
      this.publish({ label: undefined, paths: [] })
      try { await transition.proceed() } finally { this.approved = false }
    } catch (error) { this.transition = transition; this.publish({ label: transition.label, error: String(error) }) }
    finally { this.publish({ busy: false }) }
  }
}

let active: EditorLifecycle | undefined
export function activateEditorLifecycle(lifecycle: EditorLifecycle): () => void {
  active = lifecycle
  return () => { if (active === lifecycle) active = undefined }
}
export function requestEditorTransition(label: string, proceed: () => unknown): boolean {
  if (!active) { proceed(); return true }
  return active.request(label, proceed)
}
export async function flushEditorRecovery(): Promise<void> { await active?.flush() }
export function editorTransitionPending(): boolean { return !!active?.getSnapshot().label }
export function editorHasDirty(): boolean { return active?.hasDirty() ?? false }
