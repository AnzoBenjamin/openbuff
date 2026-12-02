import fs from 'fs'
import os from 'os'
import path from 'path'
import { pathToFileURL } from 'url'

import { validateAgents } from '../validate-agents'

import { mcpConfigOriginForPath } from './load-mcp-config'
import { loadMarkdownAgent } from './load-markdown-agent'

import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import { markAllMCPConfigOrigins } from '@codebuff/common/mcp/client'
import {
  defaultTrustedBundleStore,
  resolveTrustedBundleHandleSteps,
} from '@codebuff/common/templates/trusted-bundle'
import { registerTrustedHandleSteps } from '@codebuff/common/templates/trusted-handle-steps'

import { buildTrustedBundle } from './trusted-bundle-builder'

import type { TrustedBundleRef } from '@codebuff/common/templates/trusted-bundle'

/**
 * Agent definition with source file path metadata.
 */
export type LoadedAgentDefinition = AgentDefinition & {
  /** The file path this agent was loaded from */
  _sourceFilePath: string
  /**
   * Serialized source text when the on-disk definition declared function
   * `handleSteps` (M2-T3): the loader stringifies it for trusted-local
   * materialization, so the inherited function-typed `handleSteps` field
   * carries a STRING at runtime. Consumers must read this typed field
   * instead of invoking `handleSteps`.
   */
  _serializedHandleSteps?: string
  /**
   * Process-local reference to the live generator the string above was taken
   * from. Lets the in-process runtime keep imports and captured constants that
   * source text cannot carry. Never valid in another process.
   */
  trustedHandleStepsRef?: string
  /**
   * Content address of the built bundle holding this agent's generator and its
   * imports. Present only when the loader was asked to build trusted bundles.
   * Plain data: it crosses process boundaries and is hash-checked on use.
   */
  trustedBundleRef?: TrustedBundleRef
  /**
   * Runtime provenance for executable-template trust boundaries (mirrors
   * common/src/types/agent-template.ts). Locally loaded definitions are
   * stamped 'local' by the loader so string handleSteps never relies on a
   * fail-open undefined default downstream.
   */
  executionSource?: 'bundled' | 'local' | 'database'
}

/**
 * Loaded agent definitions keyed by agent ID.
 */
export type LoadedAgents = Record<string, LoadedAgentDefinition>

/**
 * Validation error for an agent that failed validation.
 */
export type AgentValidationError = {
  /** The agent's ID */
  agentId: string
  /** The source file path where the agent was loaded from */
  filePath: string
  /** The validation error message */
  message: string
}

/**
 * Result returned by loadLocalAgents when validate: true.
 * Contains both the valid agents and any validation errors.
 */
export type LoadLocalAgentsResult = {
  /** Valid agent definitions that passed validation */
  agents: LoadedAgents
  /** Validation errors for agents that failed validation */
  validationErrors: AgentValidationError[]
}

const agentFileExtensions = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs'])
const entrypointManifest = 'agent-entrypoints.json'
const maxManifestBytes = 64 * 1024
const artifactDirectories = new Set([
  'sessions',
  'evidence',
  'fixture',
  'fixtures',
  '__fixtures__',
  'scratch',
  'generated',
  '__generated__',
  'artifacts',
  'build',
  'dist',
  'out',
  'node_modules',
  'skills',
  'types',
  'test',
  'tests',
  '__tests__',
  'e2e',
])
const artifactStem =
  /(?:^|\.)(?:d|test|spec|fixture|fixtures|generated|scratch|evidence)(?:\.|$)/i

function isCodeEntrypointName(name: string): boolean {
  const ext = path.extname(name)
  return (
    !name.startsWith('.') &&
    agentFileExtensions.has(ext.toLowerCase()) &&
    !artifactStem.test(name.slice(0, -ext.length))
  )
}

function isDeclaredEntrypoint(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const parts = value.split('/')
  if (
    !parts.every(
      (part) =>
        part.length > 0 &&
        !part.startsWith('.') &&
        !part.endsWith('.') &&
        !/[^\w.-]/.test(part),
    )
  ) {
    return false
  }
  const fileName = parts.pop()
  return (
    fileName !== undefined &&
    isCodeEntrypointName(fileName) &&
    !parts.some((dir) => artifactDirectories.has(dir.toLowerCase()))
  )
}

function readEntrypointManifest(filePath: string): unknown[] {
  const fd = fs.openSync(
    filePath,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  )
  try {
    if (!fs.fstatSync(fd).isFile()) {
      throw new Error('Manifest must be a regular file')
    }
    const bytes = Buffer.alloc(maxManifestBytes + 1)
    let count = 0
    while (count < bytes.length) {
      const read = fs.readSync(fd, bytes, count, bytes.length - count, count)
      if (read === 0) break
      count += read
    }
    if (count > maxManifestBytes) throw new Error('Manifest exceeds 64 KiB')
    const parsed: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(
        bytes.subarray(0, count),
      ),
    )
    if (!Array.isArray(parsed)) {
      throw new Error('Expected a JSON array of code paths')
    }
    return parsed
  } finally {
    fs.closeSync(fd)
  }
}

type Entrypoint = {
  agentsDir: string
  relativePath: string
  manifestPath?: string
}

function discoverEntrypoints(
  agentsDir: string,
  onManifestError: (filePath: string, message: string) => void,
): Entrypoint[] {
  let entries: fs.Dirent[]
  try {
    // A default home root must not alias an untrusted project's .agents.
    if (!fs.lstatSync(agentsDir).isDirectory()) return []
    entries = fs.readdirSync(agentsDir, { withFileTypes: true })
  } catch {
    // Local agent directories may be absent or unreadable.
    return []
  }

  const directFiles = entries.filter((entry) => entry.isFile())
  const entrypoints: Entrypoint[] = directFiles
    .filter(({ name }) => path.extname(name).toLowerCase() === '.md')
    .map(({ name }) => ({ agentsDir, relativePath: name }))

  const manifest = entries.find(({ name }) => name === entrypointManifest)
  if (!manifest) {
    // Only direct files are implicit legacy entrypoints. Never walk subtrees.
    entrypoints.push(
      ...directFiles
        .filter(({ name }) => isCodeEntrypointName(name))
        .map(({ name }) => ({ agentsDir, relativePath: name })),
    )
    return entrypoints
  }

  // An explicit manifest is authoritative for executable code; a broken
  // manifest must not silently enable the broader direct-file convention.
  const manifestPath = path.join(agentsDir, manifest.name)
  try {
    if (!manifest.isFile()) {
      throw new Error('Manifest must be a regular file, not a link')
    }
    for (const value of new Set(readEntrypointManifest(manifestPath))) {
      if (isDeclaredEntrypoint(value)) {
        entrypoints.push({ agentsDir, relativePath: value, manifestPath })
      } else {
        const label =
          typeof value === 'string'
            ? JSON.stringify(value)
            : '(non-string entry)'
        onManifestError(
          manifestPath,
          `Refusing agent entrypoint ${label}: expected a literal relative code path outside artifact directories`,
        )
      }
    }
  } catch (error) {
    onManifestError(
      manifestPath,
      error instanceof Error ? error.message : String(error),
    )
  }
  return entrypoints
}

function checkEntrypointPath({ agentsDir, relativePath }: Entrypoint) {
  // Recheck just before loading: an earlier import may have changed the tree.
  // lstat refuses symlink aliases at the root, directories and final file.
  const segments = relativePath.split('/')
  let current = agentsDir
  for (const segment of segments) {
    if (!fs.lstatSync(current).isDirectory()) {
      throw new Error('Agent entrypoint must use real directories, not links')
    }
    current = path.join(current, segment)
  }
  if (!fs.lstatSync(current).isFile()) {
    throw new Error('Agent entrypoint must be a regular file, not a link')
  }
}

const getDefaultAgentDirs = (includeProjectAgents: boolean) => {
  const cwdAgents = path.join(process.cwd(), '.agents')
  const parentAgents = path.join(process.cwd(), '..', '.agents')
  const homeAgents = path.join(os.homedir(), '.agents')
  // Load lowest priority first so later assignments produce the documented
  // project > parent > home precedence for duplicate agent ids.
  return includeProjectAgents
    ? [homeAgents, parentAgents, cwdAgents]
    : [homeAgents]
}

/**
 * Load agent definitions from `.agents` directories.
 *
 * By default, searches only `{homedir}/.agents`. Project and parent agent
 * definitions require `includeProjectAgents: true`. Passing `agentsPath`
 * explicitly trusts that directory in place of the default locations.
 *
 * Direct `.ts`, `.tsx`, `.js`, `.mjs`, and `.cjs` files are legacy executable
 * entrypoints; tests, declarations and artifact filenames are ignored. To
 * migrate nested definitions, add `agent-entrypoints.json` in the agents root,
 * containing an array such as `["direct.ts", "team/agents/reader.ts"]`. When
 * present, this manifest lists **all** code entrypoints in that root. Use
 * literal `/`-separated paths (letters, digits, `_`, `-`, `.` per component),
 * no symlinks, hidden paths or session/evidence/fixture/scratch/generated
 * directories. A malformed manifest does not fall back to direct code.
 *
 * Top-level `.md` declarative agents are not listed in the manifest. Within
 * one root Markdown is loaded before code so existing code wins. Entrypoint
 * selection is not a sandbox: trusted modules can import their own dependencies.
 * TypeScript files are loaded natively by Bun's runtime.
 *
 * @param options.agentsPath - Optional path to a specific agents directory
 * @param options.verbose - Whether to log errors during loading
 * @param options.validate - Whether to validate agents after loading
 * @returns When validate is false/omitted: Record of agent definitions keyed by agent ID.
 *          When validate is true: Object with valid agents and validation errors.
 *
 * @example
 * ```typescript
 * // Load from default locations
 * const agents = await loadLocalAgents({ verbose: true })
 *
 * // Explicitly trust executable project/parent agents
 * const trustedAgents = await loadLocalAgents({ includeProjectAgents: true })
 *
 * // Load from a specific directory
 * const agents = await loadLocalAgents({ agentsPath: './my-agents' })
 *
 * // Load and validate agents - returns both valid agents and errors
 * const { agents, validationErrors } = await loadLocalAgents({ validate: true })
 * if (validationErrors.length > 0) {
 *   console.error('Some agents failed validation:', validationErrors)
 * }
 *
 * // Access source file path for debugging
 * for (const agent of Object.values(agents)) {
 *   console.log(`${agent.id} loaded from ${agent._sourceFilePath}`)
 * }
 *
 * // Use with client.run()
 * const result = await client.run({
 *   agent: 'my-agent',
 *   agentDefinitions: Object.values(agents),
 *   prompt: 'Hello',
 * })
 * ```
 */
// Overload: validate: true returns result with agents and errors
export async function loadLocalAgents(options: {
  agentsPath?: string
  includeProjectAgents?: boolean
  verbose?: boolean
  validate: true
  trustedBundles?: { projectRoot: string }
}): Promise<LoadLocalAgentsResult>

// Overload: validate: false or omitted returns just agents (backward compatible)
export async function loadLocalAgents(options: {
  agentsPath?: string
  includeProjectAgents?: boolean
  verbose?: boolean
  validate?: false
  trustedBundles?: { projectRoot: string }
}): Promise<LoadedAgents>

// Implementation
export async function loadLocalAgents({
  agentsPath,
  includeProjectAgents = false,
  verbose = false,
  validate = false,
  trustedBundles,
}: {
  agentsPath?: string
  includeProjectAgents?: boolean
  verbose?: boolean
  validate?: boolean
  /**
   * Opt in to content-addressed bundles for agents that declare
   * `handleSteps`. Each such entrypoint is built together with its imports and
   * stored under `<projectRoot>/.openbuff/trusted-bundles`, the store a run
   * for that project root reads from. An agent whose bundle cannot be built, or
   * whose default export has no generator `handleSteps`, is reported as a load
   * error instead of silently running without its imports.
   */
  trustedBundles?: { projectRoot: string }
}): Promise<LoadedAgents | LoadLocalAgentsResult> {
  const agents: LoadedAgents = {}
  const loadErrors: AgentValidationError[] = []

  const agentDirs = agentsPath
    ? [path.resolve(agentsPath)]
    : getDefaultAgentDirs(includeProjectAgents)
  const reportManifestError = (filePath: string, message: string) => {
    loadErrors.push({ agentId: '(entrypoints)', filePath, message })
    if (verbose) console.error(`Error loading ${filePath}: ${message}`)
  }
  const entrypoints = agentDirs.flatMap((dir) =>
    discoverEntrypoints(dir, reportManifestError),
  )

  for (const entrypoint of entrypoints) {
    const { agentsDir, relativePath, manifestPath } = entrypoint
    const fullPath = path.join(agentsDir, relativePath)
    const markdown = path.extname(fullPath).toLowerCase() === '.md'
    try {
      checkEntrypointPath(entrypoint)
      // Cache-bust to ensure fresh imports when agent files change.
      const agentModule = markdown
        ? loadMarkdownAgent(fullPath)
        : await import(`${pathToFileURL(fullPath).href}?update=${Date.now()}`)
      if (!agentModule) {
        continue
      }
      const agentDefinition = agentModule.default ?? agentModule

      if (!agentDefinition?.id) {
        if (verbose) {
          console.error(
            `Agent definition missing required attribute (id): ${fullPath}`,
          )
        }
        continue
      }

      if (agentDefinition.model === '') {
        if (verbose) {
          console.error(`Agent definition has invalid empty model: ${fullPath}`)
        }
        continue
      }

      const processedAgentDefinition: LoadedAgentDefinition = {
        ...agentDefinition,
        _sourceFilePath: fullPath,
      }
      if (agentDefinition.handleSteps) {
        processedAgentDefinition.handleSteps =
          agentDefinition.handleSteps.toString()
        // M2-T3: keep the serialized source on a typed field so consumers can
        // read it without reaching into the function-typed handleSteps field.
        processedAgentDefinition._serializedHandleSteps =
          agentDefinition.handleSteps.toString()
        const ref = registerTrustedHandleSteps(agentDefinition.handleSteps)
        if (ref) processedAgentDefinition.trustedHandleStepsRef = ref
        if (trustedBundles) {
          if (markdown || !agentModule.default?.handleSteps) {
            throw new Error(
              'trusted bundles require a default export that declares handleSteps',
            )
          }
          const storeDir = defaultTrustedBundleStore(trustedBundles.projectRoot)
          const built = await buildTrustedBundle({
            entrypoint: fullPath,
            storeDir,
          })
          // Prove the stored bytes load and expose a generator before the
          // reference is handed to a run.
          resolveTrustedBundleHandleSteps(built.ref, storeDir)
          processedAgentDefinition.trustedBundleRef = built.ref
        }
      }

      // Locally loaded templates are trusted local code: stamp the execution
      // source explicitly so string handleSteps never relies on a fail-open
      // undefined default downstream. Never overwrite a value the agent file
      // itself already set.
      if (!processedAgentDefinition.executionSource) {
        processedAgentDefinition.executionSource = 'local'
      }

      // Mark the loaded MCP configs with their trusted origin ('user' under
      // the home dir, 'project' otherwise). Applied AFTER the final spread
      // into processedAgentDefinition so the mark lands on the exact config
      // objects that will reach getMCPClient.
      markAllMCPConfigOrigins(
        processedAgentDefinition.mcpServers,
        mcpConfigOriginForPath(fullPath),
      )

      agents[processedAgentDefinition.id] = processedAgentDefinition
    } catch (error) {
      if (manifestPath) {
        reportManifestError(
          manifestPath,
          `Cannot load agent entrypoint ${JSON.stringify(relativePath)}: ${error instanceof Error ? error.message : String(error)}`,
        )
        continue
      }
      // Import failures of executable entrypoints are structured diagnostics
      // too; otherwise a throwing module vanishes with validationErrors: [].
      loadErrors.push({
        agentId: path.basename(fullPath, path.extname(fullPath)),
        filePath: fullPath,
        message:
          error instanceof Error
            ? error.message
            : markdown
              ? 'Invalid declarative Markdown agent'
              : 'Agent module failed to import',
      })
      if (verbose) {
        console.error(
          `Error loading agent from file ${fullPath}:`,
          error instanceof Error ? error.message : error,
        )
      }
    }
  }

  // Validate agents if requested
  if (validate) {
    const validationErrors: AgentValidationError[] = [...loadErrors]

    if (Object.keys(agents).length > 0) {
      const result = await validateAgents(Object.values(agents))

      if (!result.success) {
        // Build a map of agent IDs to their validation errors. M2-T3: prefer
        // the structured agentId validateAgents recovered from the composite
        // key it built; the legacy "_index"-suffix fallback stays for errors
        // whose id is not a composite key (e.g. the network-error path).
        const errorsByAgentId = new Map<string, string>()
        for (const err of result.validationErrors) {
          const lastUnderscoreIdx = err.id.lastIndexOf('_')
          const fallbackAgentId =
            lastUnderscoreIdx > 0 ? err.id.slice(0, lastUnderscoreIdx) : err.id
          const agentId = err.agentId ?? fallbackAgentId
          if (!errorsByAgentId.has(agentId)) {
            errorsByAgentId.set(agentId, err.message)
          }
        }

        // Filter out invalid agents and collect validation errors
        for (const agentId of Object.keys(agents)) {
          const errorMessage = errorsByAgentId.get(agentId)
          if (errorMessage) {
            const agent = agents[agentId]
            validationErrors.push({
              agentId,
              filePath: agent._sourceFilePath,
              message: errorMessage,
            })
            if (verbose) {
              console.error(
                `Validation failed for agent '${agentId}': ${errorMessage}`,
              )
            }
            delete agents[agentId]
          }
        }
      }
    }

    return { agents, validationErrors }
  }

  return agents
}
