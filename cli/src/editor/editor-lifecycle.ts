import type { EditorRecoverySnapshot } from './editor-persistence'

export type EditorTrackedState = EditorRecoverySnapshot & { dirty: boolean }
export interface EditorRegistration {
  snapshot(): EditorTrackedState
  save(): Promise<boolean>
}
export interface EditorLifecyclePersistence {
  initializeRecovery(): Promise<void>
  enqueueRecovery(state: EditorTrackedState): void
  enqueueRecoveryBatch?(states: readonly EditorTrackedState[]): void
  retainRecovery?(states: readonly EditorRecoverySnapshot[]): void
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

const sameSnapshot = (a: EditorRecoverySnapshot, b: EditorRecoverySnapshot) =>
  a.version === b.version && a.baseHash === b.baseHash && a.baseText === b.baseText && a.text === b.text

/** Recovery contains data only. Continuations are live user actions, never persisted. */
export class EditorLifecycle {
  readonly ready: Promise<void>
  private registrations = new Map<string, EditorRegistration>()
  private batchRegistrations = new Map<string, EditorRegistration & { isCurrent(): boolean }>()
  private states = new Map<string, EditorTrackedState>()
  private retained = new Map<string, EditorRecoverySnapshot>()
  private unconfirmed = new Set<string>()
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
  private liveRegistrations(): Map<string, EditorRegistration> {
    for (const [path, registration] of this.batchRegistrations)
      if (!registration.isCurrent()) this.batchRegistrations.delete(path)
    return new Map([...this.batchRegistrations, ...this.registrations])
  }
  track(state: EditorTrackedState): void {
    // Failed writes retain the live owner's state and block a lossy transition.
    this.retained.delete(state.path)
    // Buffer snapshots have frozen metadata and an immutable, lazy text
    // generation. Spreading one would flatten the rope on every keystroke.
    this.states.set(state.path, Object.isFrozen(state) ? state : { ...state })
    try {
      this.persistence.enqueueRecovery(state)
      this.unconfirmed.delete(state.path)
      if (!state.dirty) this.states.delete(state.path)
    } catch (error) {
      this.unconfirmed.add(state.path)
      this.publish({ error: `Recovery failed; edits retained in memory: ${String(error)}` })
      throw error
    }
  }
  /** Synchronous write-ahead boundary. Staging failure must not become a live edit or a retry. */
  journalBatch = (states: readonly EditorTrackedState[]): void => {
    if (!this.persistence.enqueueRecoveryBatch) throw new Error('Durable batch recovery is unavailable; nothing applied.')
    this.persistence.enqueueRecoveryBatch(states)
  }
  /** Install only states already journaled and published to the live buffers. */
  adoptBatch(states: readonly EditorTrackedState[], registrations?: ReadonlyMap<string, EditorRegistration & { isCurrent(): boolean }>): void {
    this.liveRegistrations()
    for (const state of states) {
      this.retained.delete(state.path)
      this.unconfirmed.delete(state.path)
      if (state.dirty) this.states.set(state.path, state)
      else this.states.delete(state.path)
      const registration = registrations?.get(state.path)
      if (state.dirty && registration) this.batchRegistrations.set(state.path, registration)
    }
  }
  /** Move deliberate snapshots out of the live tracking namespace before relinquishing edits. */
  retain(states: readonly EditorRecoverySnapshot[]): void {
    if (!states.length) return
    if (!this.persistence.retainRecovery) throw new Error('Durable retained recovery is unavailable')
    this.persistence.retainRecovery(states)
    for (const state of states) {
      this.retained.set(state.path, state)
      this.unconfirmed.delete(state.path)
      this.states.delete(state.path)
    }
  }
  flush = async (): Promise<void> => {
    // A host without recovery capability can still browse and exit cleanly.
    // Failed or pending tracked edits must continue to block a lossy teardown.
    if (!this.states.size && !this.hasDirty()) return
    await this.ready
    const registrations = this.liveRegistrations()
    for (const [path, registration] of registrations) {
      const snapshot = registration.snapshot()
      const tracked = this.states.get(path), retained = this.retained.get(path)
      // Exit flushes again while the pane may still be mounted. Do not journal
      // the exact draft just moved from the live namespace by Keep.
      if (!tracked && retained && sameSnapshot(retained, snapshot)) continue
      // A clean reopened tab does not own any deliberate draft for that path.
      if ((snapshot.dirty || tracked) && (!tracked || this.unconfirmed.has(path) ||
        !sameSnapshot(tracked, snapshot) || tracked.dirty !== snapshot.dirty)) this.track(snapshot)
    }
    for (const path of this.unconfirmed) this.track(this.states.get(path)!)
    await this.persistence.flushRecovery()
  }
  listRecovery = async () => { await this.ready; return this.persistence.listRecovery() }
  hasDirty = () => [...this.states.values()].some(state => state.dirty) ||
    [...this.liveRegistrations().values()].some(registration => registration.snapshot().dirty)
  request(label: string, proceed: () => unknown, paths?: readonly string[]): boolean {
    if (this.approved) { proceed(); return true }
    if (this.transition) return false
    const dirty = new Set([...this.states.values()].filter(state => state.dirty).map(state => state.path))
    for (const [path, registration] of this.liveRegistrations()) if (registration.snapshot().dirty) dirty.add(path)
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
          const registration = this.liveRegistrations().get(path)
          if (!registration || !(await registration.save()) || registration.snapshot().dirty)
            throw new Error(`Could not save ${path}; resolve its conflict or keep recovery`)
          this.track(registration.snapshot())
        }
        await this.persistence.flushRecovery()
      }
      // Keep commits snapshots before releasing the live owner. A future restart
      // lists these bytes; it never executes this continuation.
      if (choice === 'keep') this.retain(this.view.paths.flatMap(path => {
        const state = this.states.get(path)
        return state?.dirty ? [state] : []
      }))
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
