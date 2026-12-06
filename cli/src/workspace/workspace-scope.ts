import { createHash } from 'node:crypto'

import ignore from '@codebuff/common/util/workspace-ignore'

import type { Ignore } from '@codebuff/common/util/workspace-ignore'
import type { WorkspaceFilesPort } from './workspace-files'

export interface WorkspaceScope { hidden: boolean; ignored: boolean }
export const DEFAULT_WORKSPACE_SCOPE: Readonly<WorkspaceScope> = Object.freeze({ hidden: false, ignored: false })
const scopes = new WeakMap<WorkspaceFilesPort, Readonly<WorkspaceScope>>()
const predicates = new WeakMap<WorkspaceFilesPort, (path: string, directory: boolean, signal?: AbortSignal) => Promise<boolean>>()
export const workspaceScopeOf = (files: WorkspaceFilesPort) => scopes.get(files)
export async function workspacePathInScope(files: WorkspaceFilesPort, path: string, signal?: AbortSignal): Promise<boolean> {
  return predicates.get(files)?.(path, false, signal) ?? true
}

type Rules = { directory: string; matcher: Ignore; revision: string }
const missing = (error: unknown) => (error as { code?: string })?.code === 'ENOENT'
const normalize = (input: string) => {
  if (input.includes('\\') || input.includes('\0') || input.startsWith('/') || /^[a-z]:/i.test(input) || input.split('/').includes('..')) {
    throw new Error('Workspace scope requires a relative path')
  }
  return input.split('/').filter(part => part && part !== '.').join('/')
}

/** A shared listing/search scope. Offsets are opaque raw-page cursors, NOT counts
 * of visible entries. The returned revision binds both the directory and every
 * ancestor .gitignore. Recreate this wrapper when changing settings. .git and
 * sensitive/symlink restrictions remain the underlying port's responsibility.
 * No global Git config, .git/info/exclude or tracked-file exception is claimed.
 */
export function createScopedWorkspaceFiles(files: WorkspaceFilesPort,
  scope: Partial<WorkspaceScope> = DEFAULT_WORKSPACE_SCOPE): WorkspaceFilesPort {
  const settings = Object.freeze({ ...DEFAULT_WORKSPACE_SCOPE, ...scope })
  const compiled = new Map<string, Ignore>() // bounded, content-addressed rules only
  async function rulesFor(directory: string, signal?: AbortSignal): Promise<Rules[]> {
    if (settings.ignored) return []
    const ancestors = ['']
    for (const part of directory.split('/').filter(Boolean)) ancestors.push([ancestors.at(-1), part].filter(Boolean).join('/'))
    if (ancestors.length > 256) throw new Error('Workspace ignore ancestry limit exceeded')
    const rules: Rules[] = []
    for (const ancestor of ancestors) {
      signal?.throwIfAborted()
      const name = ancestor ? `${ancestor}/.gitignore` : '.gitignore'
      let text = '', revision = 'missing'
      try {
        const snapshot = await files.readFile(name, signal)
        signal?.throwIfAborted()
        if (snapshot.truncated || snapshot.kind !== 'text') throw new Error(`Cannot completely read ignore rules: ${name}`)
        text = snapshot.text
        revision = createHash('sha256').update(text).digest('hex')
      } catch (error) {
        signal?.throwIfAborted()
        if (!missing(error)) throw error
      }
      let matcher = compiled.get(revision)
      if (!matcher) {
        matcher = ignore().add(text)
        compiled.set(revision, matcher)
        if (compiled.size > 64) compiled.delete(compiled.keys().next().value!)
      }
      rules.push({ directory: ancestor, matcher, revision })
    }
    return rules
  }
  function visible(input: string, directory: boolean, rules: Rules[]) {
    const parts = input.split('/')
    if (parts.some(part => part.toLowerCase() === '.git')) return false
    if (!settings.hidden && parts.some(part => part.startsWith('.'))) return false
    if (settings.ignored) return true
    // Evaluate each ancestor first: Git cannot reinclude a child of an excluded
    // directory. Within admitted directories, deeper negations override parents.
    for (let i = 1; i <= parts.length; i++) {
      const candidate = parts.slice(0, i).join('/') + (i < parts.length || directory ? '/' : '')
      let ignored = false
      for (const rule of rules) {
        const prefix = rule.directory ? `${rule.directory}/` : ''
        if (!candidate.startsWith(prefix) || candidate === prefix) continue
        const result = rule.matcher.test(candidate.slice(prefix.length))
        if (result.ignored) ignored = true
        else if (result.unignored) ignored = false
      }
      if (ignored) return false
    }
    return true
  }
  const scoped: WorkspaceFilesPort = {
    readFile: (name, signal) => files.readFile(name, signal),
    ...(files.readRange ? { readRange: (name, options, signal) => files.readRange!(name, options, signal) } satisfies Pick<WorkspaceFilesPort, 'readRange'> : {}),
    async listDirectory(input, signal, page) {
      signal?.throwIfAborted()
      const directory = normalize(input)
      const rules = await rulesFor(directory, signal)
      const ruleVersion = createHash('sha256').update(JSON.stringify([settings, rules.map(r => [r.directory, r.revision])])).digest('hex')
      let rawRevision: string | undefined
      if (page?.revision !== undefined) {
        let parsed: unknown
        try { parsed = JSON.parse(page.revision) } catch { throw new Error('Workspace scope revision changed') }
        if (!Array.isArray(parsed) || parsed[0] !== ruleVersion || parsed[1] !== directory) throw new Error('Workspace scope revision changed')
        rawRevision = parsed[2] ?? undefined
      }
      if (directory && !visible(directory, true, rules)) return { path: directory, entries: [], truncated: false }
      const limit = Math.min(2000, page?.limit ?? 2000)
      let offset = page?.offset ?? 0
      if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid scoped directory page bounds')
      const entries: Awaited<ReturnType<WorkspaceFilesPort['listDirectory']>>['entries'] = []
      let truncated = false, nextOffset: number | undefined
      do {
        const listing = await files.listDirectory(directory, signal, { offset, limit: limit - entries.length, revision: rawRevision })
        signal?.throwIfAborted()
        if (rawRevision !== undefined && listing.revision !== undefined && rawRevision !== listing.revision) throw new Error('Workspace directory revision changed')
        rawRevision ??= listing.revision
        entries.push(...listing.entries.filter(entry => visible(entry.path, entry.kind === 'directory', rules)))
        truncated = listing.truncated
        nextOffset = listing.nextOffset
        if (nextOffset === undefined) break // old injected ports may expose only a bounded capture
        if (nextOffset <= offset) throw new Error('Workspace directory cursor did not advance')
        offset = nextOffset
      } while (truncated && entries.length < limit)
      // Reject changed ignore content rather than returning a mixed-policy page.
      const fresh = await rulesFor(directory, signal)
      if (fresh.some((rule, i) => rule.revision !== rules[i]?.revision)) throw new Error('Workspace scope revision changed')
      return { path: directory, entries, truncated, revision: JSON.stringify([ruleVersion, directory, rawRevision ?? null]),
        ...(nextOffset !== undefined ? { nextOffset } : {}) }
    },
  }
  scopes.set(scoped, settings)
  predicates.set(scoped, async (input, directory, signal) => {
    const name = normalize(input)
    return visible(name, directory, await rulesFor(name.split('/').slice(0, -1).join('/'), signal))
  })
  return scoped
}
