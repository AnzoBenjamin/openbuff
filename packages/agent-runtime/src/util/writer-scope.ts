import path from 'node:path'
import {
  normalizeAgentIdForLookup,
  parseAgentId,
} from '@codebuff/common/util/agent-id-parsing'
import { getSandboxProjectRoot } from '@codebuff/common/util/filesystem-sandbox'
import { getHostReadProjectRoot } from '@codebuff/common/util/project-path-containment'
import { isMandatorySensitiveReadPath } from '@codebuff/common/util/sensitive-paths'

import { scopePatternMatches } from './filesystem-scope'

import type { AgentHandoff } from '@codebuff/common/types/agent-handoff'
import type { AgentTemplate } from '@codebuff/common/types/agent-template'
import type { CodebuffFileSystem } from '@codebuff/common/types/filesystem'
import type { WriterMutationConstraint } from '@codebuff/common/types/writer-mutation-authority'

export const WRITER_SCOPE_ERROR = 'filesystem_write_scope_denied'

// This symbol survives runtime template spreads (including inline/model tier
// projections), but is never part of a template schema or serialized params.
const admittedWriterScope = Symbol('admitted writer scope')
type Ceiling = Readonly<{
  allows: (relativePath: string) => boolean
  leaseOwnerDepths?: readonly number[]
}>
type ScopedTemplate = AgentTemplate & { [admittedWriterScope]?: Ceiling }
type WriterRole = 'test-writer' | 'doc-writer' | 'repair-editor'

const staticPatterns: Readonly<
  Record<Exclude<WriterRole, 'repair-editor'>, readonly string[]>
> = {
  'test-writer': [
    '**/*.test.*',
    '**/*.spec.*',
    '**/__tests__/**',
    '**/test/**',
    '**/tests/**',
  ],
  'doc-writer': ['**/docs/**', '**/README*', '**/*.md', '**/*.mdx'],
}

export function shippedWriterRole(id: string): WriterRole | undefined {
  const { publisherId, agentId } = parseAgentId(normalizeAgentIdForLookup(id))
  if (publisherId && publisherId !== 'openbuff' && publisherId !== 'codebuff')
    return
  if (
    agentId === 'test-writer' ||
    agentId === 'doc-writer' ||
    agentId === 'repair-editor'
  )
    return agentId
  return undefined
}

const denyAll: Ceiling = Object.freeze({ allows: () => false })
const forPatterns = (patterns: readonly string[]): Ceiling =>
  Object.freeze({
    allows: (candidate: string) =>
      patterns.some((pattern) => scopePatternMatches(candidate, pattern)),
  })
const stockCeilings = {
  'test-writer': forPatterns(staticPatterns['test-writer']),
  'doc-writer': forPatterns(staticPatterns['doc-writer']),
  // Direct selection or restoration alone provides no admitted handoff.
  'repair-editor': denyAll,
}

export function getWriterCeiling(
  template: { id?: string; [admittedWriterScope]?: Ceiling },
): Ceiling | undefined {
  const role = template.id ? shippedWriterRole(template.id) : undefined
  return (
    template[admittedWriterScope] ?? (role ? stockCeilings[role] : undefined)
  )
}

export function writerProjectRelative(
  projectRoot: string,
  rawPath: string,
): string | undefined {
  const portable = rawPath.replace(/\\/g, '/')
  if (
    !projectRoot ||
    !path.isAbsolute(projectRoot) ||
    !portable.trim() ||
    portable.includes('\0') ||
    portable.startsWith('//') ||
    portable.split('/').includes('..') ||
    /:/.test(
      process.platform === 'win32'
        ? portable.replace(/^[A-Za-z]:\//, '/')
        : portable,
    )
  )
    return
  const relative = path
    .relative(projectRoot, path.resolve(projectRoot, portable))
    .split(path.sep)
    .join('/')
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith('../') ||
    path.isAbsolute(relative) ||
    (process.platform === 'win32' &&
      relative.split('/').some((segment) => /[ .]$/.test(segment)))
  )
    return
  return relative
}

function scopePatterns(
  projectRoot: string,
  paths: readonly string[],
  exact: boolean,
): string[] {
  return paths.flatMap((entry) => {
    const relative = writerProjectRelative(projectRoot, entry)
    return relative && (!exact || !/[*?]/.test(relative)) ? [relative] : []
  })
}

export function deriveWriterCeiling(params: {
  child: AgentTemplate
  parent: AgentTemplate
  handoff: AgentHandoff | undefined
  projectRoot: string
}): AgentTemplate {
  const { child, parent, handoff, projectRoot } = params
  const role = shippedWriterRole(child.id)
  const inherited = getWriterCeiling(parent)
  const previouslyAdmitted = (child as ScopedTemplate)[admittedWriterScope]
  if (!role && !inherited && !previouslyAdmitted) return child
  const limits = [inherited, previouslyAdmitted].filter(
    (limit): limit is Ceiling => limit !== undefined,
  )
  if (role === 'repair-editor') {
    // A finding describes what to fix; the parent's exact writable list is
    // the authority for where. A repair can also need a companion file or a
    // move destination that the reviewer did not (or could not) cite.
    const allowed = new Set(
      scopePatterns(projectRoot, handoff?.permissions.writablePaths ?? [], true)
        .filter((entry) =>
          ordinaryMutationPath(entry) && limits.every((limit) => limit.allows(entry)),
        ),
    )
    if (!handoff?.findings.length || allowed.size === 0)
      throw new Error(
        'repair-editor requires a handoff with findings and at least one admitted exact project file in permissions.writablePaths.',
      )
    limits.push(
      Object.freeze({
        allows: (relativePath: string) => allowed.has(relativePath),
      }),
    )
  } else {
    if (role) limits.push(stockCeilings[role])
    if (handoff)
      limits.push(
        forPatterns(
          scopePatterns(projectRoot, handoff.permissions.writablePaths, false),
        ),
      )
  }
  return {
    ...child,
    [admittedWriterScope]: Object.freeze({
      leaseOwnerDepths: Object.freeze([
        ...(handoff?.permissions.writablePaths.length ? [0] : []),
        ...(inherited?.leaseOwnerDepths ?? []).map((depth) => depth + 1),
      ]),
      allows: (candidate: string) =>
        limits.every((limit) => limit.allows(candidate)),
    }),
  } as ScopedTemplate
}

// These are ordinary project files only, not git/internal or PLAN artifacts.
function ordinaryMutationPath(relative: string): boolean {
  const lower = relative.toLowerCase()
  return (
    !lower.split('/').includes('.git') &&
    !lower.startsWith('.openbuff/') &&
    !lower.startsWith('.agents/sessions/') &&
    !isMandatorySensitiveReadPath(lower)
  )
}

const scopedTools = new Set([
  'read_files',
  'read_outline',
  'read_subtree',
  'list_directory',
  'glob',
  'edit_transaction',
  'str_replace',
  'write_file',
  'replace_range',
  'rewrite_symbol',
  'set_output',
  'end_turn',
  'task_completed',
  'spawn_agents',
  'spawn_agent_inline',
])

/** A ceiling, never a capability grant: normal template tool checks still apply. */
export function isScopedWriterTool(toolName: string): boolean {
  return scopedTools.has(toolName)
}

/** Check each path component without accepting symlinks or multi-link files. */
export async function verifyWriterMutationPath(
  fileSystem: CodebuffFileSystem,
  canonicalRoot: string,
  relative: string,
): Promise<boolean> {
  if (!fileSystem.lstat) return false
  const parts = relative.split('/')
  let current = canonicalRoot
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]!)
    let stat
    try {
      stat = await fileSystem.lstat(current)
    } catch (error) {
      // Only a missing leaf under a verified existing directory can be created.
      return i === parts.length - 1 && (error as NodeJS.ErrnoException).code === 'ENOENT'
    }
    try {
      if (
        stat.isSymbolicLink() ||
        (i === parts.length - 1
          ? !stat.isFile() || stat.nlink !== 1
          : !stat.isDirectory()) ||
        String(await fileSystem.realpath(current)) !== current
      ) return false
    } catch {
      // A failed realpath for an observed node is not a missing-path proof.
      return false
    }
  }
  return true
}

/**
 * Verify an ordinary file target using the actor's live filesystem. Existing
 * nodes must have a proven canonical spelling with no alias; a future file
 * can be checked relative to its nearest existing, verified directory.
 */
type WriterMutationBinding =
  | { allowed: true; constraint: WriterMutationConstraint }
  | { allowed: false; reason: 'workspace_verifier_unavailable' | 'no_write_targets' }
  | { allowed: false; reason: 'outside_admitted_scope' | 'project_path_unverified'; targetIndex: number }

export async function bindWriterMutation(params: {
  ceiling: Ceiling
  projectRoot: string
  fileSystem: CodebuffFileSystem | undefined
  paths: readonly string[]
}): Promise<WriterMutationBinding> {
  const { ceiling, projectRoot, fileSystem, paths } = params
  const hostRoot = getSandboxProjectRoot()
  if (paths.length === 0) return { allowed: false, reason: 'no_write_targets' }
  if (
    !hostRoot ||
    !projectRoot ||
    path.resolve(hostRoot) !== path.resolve(projectRoot) ||
    !fileSystem?.lstat
  )
    return { allowed: false, reason: 'workspace_verifier_unavailable' }
  const root = path.resolve(hostRoot)
  try {
    const canonicalRoot = String(await fileSystem.realpath(root))
    const capturedRoot = fileSystem.hostReadPolicy
      ? getHostReadProjectRoot(fileSystem.hostReadPolicy)
      : undefined
    if (
      !path.isAbsolute(canonicalRoot) ||
      (capturedRoot && (capturedRoot.projectRoot !== root || capturedRoot.realProjectRoot !== canonicalRoot)) ||
      !(await fileSystem.stat(canonicalRoot)).isDirectory()
    )
      return { allowed: false, reason: 'workspace_verifier_unavailable' }
    const admitted = new Set<string>()
    for (const [targetIndex, raw] of paths.entries()) {
      const relative = writerProjectRelative(root, raw)
      if (!relative || !ordinaryMutationPath(relative) || !ceiling.allows(relative))
        return { allowed: false, reason: 'outside_admitted_scope', targetIndex }
      if (admitted.has(relative)) continue
      if (!(await verifyWriterMutationPath(fileSystem, canonicalRoot, relative)))
        return { allowed: false, reason: 'project_path_unverified', targetIndex }
      admitted.add(relative)
    }
    const constraint: WriterMutationConstraint = Object.freeze({
      leaseOwnerDepths: ceiling.leaseOwnerDepths ?? [],
      allows(target: Parameters<WriterMutationConstraint['allows']>[0]) {
        const relative = target.portablePath
        return (
          target.scope === 'project' &&
          path.resolve(target.projectRoot) === root &&
          admitted.has(relative) &&
          writerProjectRelative(canonicalRoot, target.canonicalPath) ===
            relative &&
          writerProjectRelative(canonicalRoot, target.operationPath) ===
            relative
        )
      },
    })
    return { allowed: true, constraint }
  } catch {
    return { allowed: false, reason: 'workspace_verifier_unavailable' }
  }
}
