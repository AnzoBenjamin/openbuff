import {
  loadExtensionsSettings as sdkLoadExtensionsSettings,
  loadSkills as sdkLoadSkills,
} from '@openbuff/sdk'

import type { ExtensionDiagnostic } from '@codebuff/common/extensions/types'

import { getProjectRoot } from '../project-files'
import { logger } from './logger'

import type { SkillDefinition, SkillsMap } from '@codebuff/common/types/skill'

// ============================================================================
// Skills cache (loaded via SDK at startup)
// ============================================================================

let skillsCache: SkillsMap = {}
let projectSkillsTrusted = true
let registryRoot: string | null = null
let loadGeneration = 0
// Skills hidden by extensions.json (kept for the Extensions UI) + settings problems.
let disabledSkillsCache: SkillsMap = {}
let skillSettingsDiagnostics: ExtensionDiagnostic[] = []

interface SkillRegistryLoadDeps {
  getRoot: () => string
  loadSkills: typeof sdkLoadSkills
  loadSettings: typeof sdkLoadExtensionsSettings
}
const defaultLoadDeps: SkillRegistryLoadDeps = {
  getRoot: () => getProjectRoot() || process.cwd(),
  loadSkills: sdkLoadSkills,
  loadSettings: sdkLoadExtensionsSettings,
}

export function invalidateSkillRegistryLoads(): void {
  loadGeneration++
}

/**
 * Initialize the skill registry by loading skills via the SDK.
 * This must be called at CLI startup.
 *
 * Skills are loaded from:
 * - ~/.agents/skills/ (global)
 * - {projectRoot}/.agents/skills/ (project, overrides global)
 */
export async function initializeSkillRegistry(
  options?: {
    trustProjectSkills?: boolean
  },
  injectedDeps: Partial<SkillRegistryLoadDeps> = {},
): Promise<void> {
  const deps = { ...defaultLoadDeps, ...injectedDeps }
  const cwd = deps.getRoot()
  const generation = ++loadGeneration
  const trustProjectSkills = options?.trustProjectSkills ?? true
  const ownsLoad = () => generation === loadGeneration && cwd === deps.getRoot()
  if (registryRoot !== cwd || projectSkillsTrusted !== trustProjectSkills)
    skillsCache = {}
  registryRoot = cwd
  projectSkillsTrusted = trustProjectSkills

  try {
    // Load skills from both global (~/.agents/skills) and project directories
    // The SDK handles merging, with project skills overriding global ones
    const loaded = await deps.loadSkills({
      cwd,
      includeProjectSkills: trustProjectSkills,
      verbose: false,
    })
    let settings: Awaited<ReturnType<typeof sdkLoadExtensionsSettings>> | null = null
    try {
      settings = await deps.loadSettings({
        cwd,
        includeProjectSettings: trustProjectSkills,
      })
    } catch (error) {
      logger.warn({ error }, 'Failed to load extensions.json')
    }
    if (!ownsLoad()) return
    const enabled: SkillsMap = {}
    const disabled: SkillsMap = {}
    const table = settings?.settings.skills ?? {}
    for (const [name, skill] of Object.entries(loaded)) {
      if (table[name]?.enabled === false) disabled[name] = skill
      else enabled[name] = skill
    }
    const diagnostics: ExtensionDiagnostic[] = [...(settings?.diagnostics ?? [])]
    for (const name of Object.keys(table)) {
      if (!Object.hasOwn(loaded, name))
        diagnostics.push({
          code: 'invalid_name',
          severity: 'warning',
          id: name,
          sourcePath: settings?.sources.at(-1) ?? 'extensions.json',
          message: `Skill '${name}' in extensions.json was not found`,
        })
    }
    skillsCache = enabled
    disabledSkillsCache = disabled
    skillSettingsDiagnostics = diagnostics
  } catch (error) {
    if (!ownsLoad()) return
    logger.warn({ error }, 'Failed to load skills')
    skillsCache = {}
    disabledSkillsCache = {}
    skillSettingsDiagnostics = []
  }
}

// ============================================================================
// Skills access
// ============================================================================

/**
 * Get all loaded skills.
 */
export function getLoadedSkills(): SkillsMap {
  return skillsCache
}

/**
 * Get a skill by name.
 */
export function getSkillByName(name: string): SkillDefinition | undefined {
  return skillsCache[name]
}

/**
 * Get the number of loaded skills.
 */
export function getSkillCount(): number {
  return Object.keys(skillsCache).length
}

export const getProjectSkillTrustStatus = (): boolean => projectSkillsTrusted

/** Skills present on disk but disabled in extensions.json. */
export const getDisabledSkills = (): SkillsMap => disabledSkillsCache

/** extensions.json problems affecting skills (invalid file, unknown names). */
export const getSkillSettingsDiagnostics = (): ExtensionDiagnostic[] => [
  ...skillSettingsDiagnostics,
]

// ============================================================================
// UI/Display utilities
// ============================================================================

/**
 * Get a message describing loaded skills for display.
 */
export function getLoadedSkillsMessage(): string | null {
  const skills = Object.values(skillsCache)

  if (skills.length === 0) {
    return null
  }

  const header = `Loaded ${skills.length} skill${skills.length === 1 ? '' : 's'}`
  const skillList = skills
    .map(
      (skill) =>
        `  - ${skill.name}: ${skill.description.slice(0, 60)}${skill.description.length > 60 ? '...' : ''}`,
    )
    .join('\n')

  return `${header}\n${skillList}`
}

// ============================================================================
// Testing utilities
// ============================================================================

/**
 * Clear cached skills. Intended for test scenarios.
 */
export function __resetSkillRegistryForTests(): void {
  invalidateSkillRegistryLoads()
  registryRoot = null
  skillsCache = {}
  disabledSkillsCache = {}
  skillSettingsDiagnostics = []
  projectSkillsTrusted = true
}
