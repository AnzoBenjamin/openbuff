import { lstatSync, realpathSync, type BigIntStats } from 'node:fs'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'

import { openLocalWorkspaceJobs, worktreeScope, type WorkspaceJobSummary } from '@openbuff/sdk'

import { patchSettingsFile, readSettingsFile, type SettingsFile } from '../utils/settings-file'
import { createWorkspaceReviewStore, type WorkspaceReviewNote } from './workspace-review'

export type WorktreeDockEntry = Readonly<{ root: string; identity: string; label: string; group?: string }>
export type WorktreeDockObservation = {
  entry: WorktreeDockEntry
  notes?: readonly WorkspaceReviewNote[]
  jobs?: readonly WorkspaceJobSummary[]
  unavailable?: string
}

const MAX_ROOTS = 12
const MAX_TEXT = 64
const identityPattern = /^[a-f0-9]{64}$/
const invalidRoot = 'Use an available canonical absolute local directory. Aliases are refused.'
const unavailableRoot = 'Worktree directory is missing, changed, or unavailable.'
const unavailableProfile = 'This profile’s dock settings could not be read.'
const changedAdmission = 'Worktree dock admission changed or is unavailable.'

const statAt = (filename: string) => lstatSync(filename, { bigint: true, throwIfNoEntry: false })
const sameNode = (a?: BigIntStats, b?: BigIntStats) => !a || !b ? a === b : a.dev === b.dev && a.ino === b.ino
const sameEntry = (a: WorktreeDockEntry, b: WorktreeDockEntry) => a.root === b.root && a.identity === b.identity
const displayText = (text: string) => Array.from(stripVTControlCharacters(text.slice(0, 4096))
  .replace(/\s+/gu, ' ').replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '').replace(/ +/g, ' ').trim())
  .slice(0, MAX_TEXT).join('').trimEnd()
const cleanGroup = (group?: string) => {
  if (group !== undefined && typeof group !== 'string') throw new Error('Worktree group must be text.')
  return group === undefined ? undefined : displayText(group) || undefined
}

function validRoot(root: unknown): root is string {
  return typeof root === 'string' && root.length <= 4096 && Buffer.byteLength(root) <= 4096 && !/[\0\p{Cs}]/u.test(root) &&
    path.isAbsolute(root) && path.resolve(root) === root &&
    // Windows drive paths only: no UNC, device, or current-drive-relative targets.
    (process.platform !== 'win32' || /^[a-z]:\\/i.test(root))
}

function physicalIdentity(root: string): string | undefined {
  if (!validRoot(root)) return undefined
  try {
    const volume = path.parse(root).root
    let name = volume, stat = statAt(name)
    for (const part of root.slice(volume.length).split(path.sep).filter(Boolean)) {
      // Never descend through a user-entered symlink, including in the ancestry.
      if (!stat?.isDirectory()) return undefined
      name = path.join(name, part)
      stat = statAt(name)
    }
    if (!stat?.isDirectory() || stat.ino === 0n || realpathSync.native(root) !== root) return undefined
    const identity = worktreeScope(root)
    return realpathSync.native(root) === root && sameNode(stat, statAt(root)) ? identity : undefined
  } catch { return undefined }
}

/** Inspect without persisting or initializing any worktree state. Pass the result to add on confirmation. */
export function inspectDockWorktree(root: string, group?: string): WorktreeDockEntry {
  const identity = physicalIdentity(root)
  if (!identity) throw new Error(invalidRoot)
  return makeEntry(root, identity, displayText(path.basename(root)) || 'Worktree', cleanGroup(group))
}

export function isDockWorktreeCurrent(entry: WorktreeDockEntry): boolean {
  return identityPattern.test(entry.identity) && physicalIdentity(entry.root) === entry.identity
}

function makeEntry(root: string, identity: string, label: string, group?: string): WorktreeDockEntry {
  return Object.freeze({ root, identity, label, ...(group === undefined ? {} : { group }) })
}

function parseDock(basis: SettingsFile): readonly WorktreeDockEntry[] {
  const raw = basis.values.worktreeDock
  if (raw === undefined) return Object.freeze([])
  const malformed = () => new Error('Invalid worktree dock metadata. Settings were not changed.')
  if (!Array.isArray(raw) || raw.length > MAX_ROOTS) throw malformed()
  const roots = new Set<string>(), identities = new Set<string>()
  return Object.freeze(raw.map(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw malformed()
    const { root, identity, label, group } = value
    if (!validRoot(root) || typeof identity !== 'string' || !identityPattern.test(identity) ||
      typeof label !== 'string' || !label || displayText(label) !== label ||
      (group !== undefined && (typeof group !== 'string' || !group || displayText(group) !== group)) ||
      Object.keys(value).some(key => !['root', 'identity', 'label', 'group'].includes(key)) ||
      roots.has(root) || identities.has(identity)) throw malformed()
    roots.add(root); identities.add(identity)
    // Missing or replaced roots are still metadata; never resolve or omit them here.
    return makeEntry(root, identity, label, group)
  }))
}

function settingsPath(profile: string): string {
  if (typeof profile !== 'string' || !profile || profile.includes('\0')) throw new Error('Invalid worktree dock profile.')
  return path.join(path.resolve(profile), 'settings.json')
}

function settingsOperation<T>(work: () => T, fallback: string): T {
  try { return work() }
  catch (error) {
    // Keep the settings helper's intentional diagnostics, not raw filesystem errors.
    if (error instanceof Error && !('code' in error)) throw error
    throw new Error(fallback)
  }
}

// readSettingsFile pins an existing profile directory, but a cold profile has
// no directory identity yet. Pin its nearest existing ancestor before review.
function coldProfileAncestor(filename: string) {
  for (let parent = path.dirname(path.dirname(filename)); ; parent = path.dirname(parent)) {
    const stat = statAt(parent)
    if (stat) {
      const physicalPath = realpathSync.native(parent), physical = statAt(physicalPath)
      if (physical?.isDirectory() && (stat.isSymbolicLink() || sameNode(stat, physical)))
        return { parent, physicalPath, stat: physical }
    } else if (path.dirname(parent) !== parent) continue
    throw new Error('The worktree dock profile directory is unavailable.')
  }
}

/** One reviewed settings basis. Keep this handle through confirmation; reopen to refresh the review. */
export function openWorktreeDock(profile: string): {
  list(): readonly WorktreeDockEntry[]
  add(entry: WorktreeDockEntry): readonly WorktreeDockEntry[]
  remove(entry: WorktreeDockEntry): readonly WorktreeDockEntry[]
  setGroup(entry: WorktreeDockEntry, group?: string): readonly WorktreeDockEntry[]
} {
  const filename = settingsPath(profile)
  let basis = settingsOperation(() => readSettingsFile(filename), unavailableProfile)
  let ancestor = basis.directory ? undefined : settingsOperation(() => coldProfileAncestor(filename), unavailableProfile)
  let entries = parseDock(basis)
  function save(next: readonly WorktreeDockEntry[]) {
    if (ancestor) {
      const current = settingsOperation(() => coldProfileAncestor(filename), unavailableProfile)
      if (ancestor.parent !== current.parent || !sameProfile(ancestor, current))
        throw new Error('Worktree dock profile changed. Reload and review again.')
    }
    basis = settingsOperation(() => patchSettingsFile(basis, { worktreeDock: next }), 'Worktree dock settings could not be saved.')
    ancestor = undefined
    entries = parseDock(basis)
    return entries
  }
  function find(entry: WorktreeDockEntry) {
    const index = entries.findIndex(candidate => sameEntry(candidate, entry))
    if (index < 0) throw new Error('That worktree is not in this dock review.')
    return index
  }
  return {
    list: () => entries,
    add(entry) {
      if (!isDockWorktreeCurrent(entry)) throw new Error(unavailableRoot)
      if (entries.some(candidate => candidate.root === entry.root || candidate.identity === entry.identity))
        throw new Error('This path is already in the dock. Remove the existing entry before adding a replacement.')
      if (entries.length >= MAX_ROOTS) throw new Error(`Worktree dock limit reached (${MAX_ROOTS} roots).`)
      const next = makeEntry(entry.root, entry.identity, displayText(path.basename(entry.root)) || 'Worktree', cleanGroup(entry.group))
      return save([...entries, next])
    },
    remove(entry) {
      const index = find(entry)
      return save(entries.filter((_, i) => i !== index))
    },
    setGroup(entry, group) {
      const index = find(entry), current = entries[index]!, next = cleanGroup(group)
      return save(entries.map((candidate, i) => i === index ? makeEntry(current.root, current.identity, current.label, next) : candidate))
    },
  }
}

function admission(filename: string, entry: WorktreeDockEntry) {
  const basis = readSettingsFile(filename)
  return basis.directory && parseDock(basis).some(candidate => sameEntry(candidate, entry)) ? basis.directory : undefined
}

function sameProfile(a: NonNullable<SettingsFile['directory']>, b?: SettingsFile['directory']) {
  return !!b && a.physicalPath === b.physicalPath && a.stat.dev === b.stat.dev && a.stat.ino === b.stat.ino
}

function noteDirectories(directory: string) {
  const checked = (name: string) => {
    const stat = statAt(name)
    if (stat && !stat.isDirectory()) throw new Error('Unsafe review note directory.')
    return stat
  }
  const state = checked(path.dirname(directory))
  return [state, state && checked(directory)] as const
}

async function readNotes(entry: WorktreeDockEntry, profilePath: string) {
  if (!isDockWorktreeCurrent(entry)) throw new Error(unavailableRoot)
  const directory = path.join(profilePath, 'state', 'review-notes')
  // The review store treats the immediate parent as configured ancestry. Don't
  // let a profile's state alias silently turn into another profile's source.
  const [state, notesDirectory] = noteDirectories(directory)
  if (notesDirectory && process.platform === 'linux' && !statAt('/proc/self/fd')?.isDirectory())
    throw new Error('Read-only review note storage is unavailable.')
  const notes = notesDirectory ? await createWorkspaceReviewStore(entry.root, directory).list() : []
  const [currentState, currentNotes] = noteDirectories(directory)
  if (!sameNode(state, currentState) || !sameNode(notesDirectory, currentNotes) || !isDockWorktreeCurrent(entry))
    throw new Error('Review note scope changed during observation.')
  return notes
}

function withCurrentJobs<T>(entry: WorktreeDockEntry, read: (jobs: ReturnType<typeof openLocalWorkspaceJobs>) => T): T {
  if (!isDockWorktreeCurrent(entry)) throw new Error(unavailableRoot)
  const jobs = openLocalWorkspaceJobs(entry.root)
  if (!jobs.isCurrent?.() || !isDockWorktreeCurrent(entry)) throw new Error(unavailableRoot)
  const result = read(jobs)
  if (!jobs.isCurrent() || !isDockWorktreeCurrent(entry)) throw new Error(unavailableRoot)
  return result
}

const readOnlyJob = (job: WorkspaceJobSummary): WorkspaceJobSummary => ({ ...job, canStop: false })

/** On-demand retained notes and same-process Jobs only, never recovery, subscriptions or relay connections. */
export async function observeDockWorktree(selected: WorktreeDockEntry, profile: string): Promise<WorktreeDockObservation> {
  // Freeze a caller-owned lookalike before awaiting any source; all reads and
  // the result must describe the same root and identity.
  const entry = Object.isFrozen(selected) ? selected : makeEntry(selected.root, selected.identity, selected.label, selected.group)
  let filename: string, directory: SettingsFile['directory']
  try {
    filename = settingsPath(profile)
    directory = admission(filename, entry)
  } catch { return { entry, unavailable: unavailableProfile } }
  if (!directory) return { entry, unavailable: 'This worktree is not admitted to this profile.' }
  if (!isDockWorktreeCurrent(entry)) return { entry, unavailable: unavailableRoot }

  const observation: WorktreeDockObservation = { entry }
  const issues: string[] = []
  try {
    const snapshot = withCurrentJobs(entry, jobs => jobs.snapshot())
    observation.jobs = snapshot.jobs.map(readOnlyJob)
    if (snapshot.omitted > 0) issues.push(`${snapshot.omitted} local Jobs omitted by the source limit.`)
  } catch { issues.push('Same-process Jobs could not be read.') }
  try { observation.notes = await readNotes(entry, directory.physicalPath) }
  catch { issues.push('Review notes could not be read.') }

  try {
    if (!sameProfile(directory, admission(filename, entry))) return { entry, unavailable: changedAdmission }
  } catch { return { entry, unavailable: changedAdmission } }
  if (!isDockWorktreeCurrent(entry)) return { entry, unavailable: unavailableRoot }
  return issues.length ? { ...observation, unavailable: issues.join(' ') } : observation
}

/** Recheck the exact selected summary at inspection time without granting stop or output authority. */
export function readDockWorktreeJob(entry: WorktreeDockEntry, profile: string, expected: WorkspaceJobSummary): WorkspaceJobSummary | undefined {
  try {
    const filename = settingsPath(profile), directory = admission(filename, entry)
    if (!directory) return undefined
    const job = withCurrentJobs(entry, jobs => jobs.job(expected.jobId))
    if (!job || job.jobId !== expected.jobId || job.runId !== expected.runId || job.agentId !== expected.agentId ||
      job.sessionId !== expected.sessionId || job.createdAt !== expected.createdAt || job.label !== expected.label ||
      job.state !== expected.state || job.completedAt !== expected.completedAt || job.exitCode !== expected.exitCode ||
      job.cleanup !== expected.cleanup || !sameProfile(directory, admission(filename, entry)) || !isDockWorktreeCurrent(entry)) return undefined
    return readOnlyJob(job)
  } catch { return undefined }
}
