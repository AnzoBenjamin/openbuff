import fs from 'fs'
import os from 'os'
import path from 'path'

import {
  SKILLS_DIR_NAME,
  SKILL_FILE_NAME,
  isValidSkillName,
} from '@codebuff/common/constants/skills'
import {
  SkillFrontmatterSchema,
  type SkillDefinition,
  type SkillsMap,
} from '@codebuff/common/types/skill'
import matter from 'gray-matter'
import { resolveExtensions, toLegacyRecord } from '@codebuff/common/extensions/resolve'

import type {
  ExtensionCandidate,
  ExtensionDiagnostic,
  ExtensionRegistrySnapshot,
  ExtensionScope,
} from '@codebuff/common/extensions/types'

// Re-export from common for backward compatibility
export { formatAvailableSkillsXml } from '@codebuff/common/util/skills'

/**
 * Parses YAML frontmatter from a SKILL.md file using gray-matter.
 * Frontmatter is expected to be between --- markers at the start of the file.
 */
function parseFrontmatter(content: string): {
  frontmatter: Record<string, unknown>
  body: string
} | null {
  try {
    const parsed = matter(content)
    if (!parsed.data || Object.keys(parsed.data).length === 0) {
      return null
    }
    return {
      frontmatter: parsed.data as Record<string, unknown>,
      body: parsed.content,
    }
  } catch {
    return null
  }
}

/**
 * Loads a single skill from a SKILL.md file.
 * Returns null if the skill is invalid.
 */
function loadSkillFromFile(
  skillDir: string,
  skillFilePath: string,
  verbose: boolean,
  diagnostics: ExtensionDiagnostic[] = [],
): SkillDefinition | null {
  const dirName = path.basename(skillDir)
  const report = (
    code: ExtensionDiagnostic['code'],
    message: string,
  ) => diagnostics.push({ code, severity: 'error', message, sourcePath: skillFilePath, id: dirName })

  // Read the file
  let content: string
  try {
    content = fs.readFileSync(skillFilePath, 'utf8')
  } catch {
    report('read_failed', `Failed to read skill file: ${skillFilePath}`)
    if (verbose) {
      console.error(`Failed to read skill file: ${skillFilePath}`)
    }
    return null
  }

  // Parse frontmatter
  const parsed = parseFrontmatter(content)
  if (!parsed) {
    report('invalid_frontmatter', `Invalid frontmatter in skill file: ${skillFilePath}`)
    if (verbose) {
      console.error(`Invalid frontmatter in skill file: ${skillFilePath}`)
    }
    return null
  }

  // Validate frontmatter
  const result = SkillFrontmatterSchema.safeParse(parsed.frontmatter)
  if (!result.success) {
    report('invalid_schema', `Invalid skill frontmatter: ${result.error.message}`)
    if (verbose) {
      console.error(
        `Invalid skill frontmatter in ${skillFilePath}: ${result.error.message}`,
      )
    }
    return null
  }

  const frontmatter = result.data

  // Verify name matches directory name
  if (frontmatter.name !== dirName) {
    report(
      'name_mismatch',
      `Skill name '${frontmatter.name}' does not match directory name '${dirName}'`,
    )
    if (verbose) {
      console.error(
        `Skill name '${frontmatter.name}' does not match directory name '${dirName}' in ${skillFilePath}`,
      )
    }
    return null
  }

  return {
    name: frontmatter.name,
    description: frontmatter.description,
    license: frontmatter.license,
    metadata: frontmatter.metadata,
    content,
    filePath: skillFilePath,
  }
}

/**
 * Discovers skills from a skills directory.
 * Looks for <skillsDir>/<skill-name>/SKILL.md files.
 */
function discoverSkillsFromDirectory(
  skillsDir: string,
  verbose: boolean,
  diagnostics: ExtensionDiagnostic[] = [],
): SkillsMap {
  const skills: SkillsMap = {}

  let entries: string[]
  try {
    entries = fs.readdirSync(skillsDir)
  } catch {
    return skills
  }

  for (const entry of entries) {
    const skillDir = path.join(skillsDir, entry)

    // Skip non-directories and invalid skill names
    try {
      const stat = fs.statSync(skillDir)
      if (!stat.isDirectory()) continue
    } catch {
      continue
    }

    if (!isValidSkillName(entry)) {
      diagnostics.push({
        code: 'invalid_name',
        severity: 'warning',
        message: `Skipping invalid skill directory name: ${entry}`,
        sourcePath: skillDir,
        id: entry,
      })
      if (verbose) {
        console.warn(`Skipping invalid skill directory name: ${entry}`)
      }
      continue
    }

    const skillFilePath = path.join(skillDir, SKILL_FILE_NAME)

    // Check if SKILL.md exists
    try {
      fs.statSync(skillFilePath)
    } catch {
      continue
    }

    const skill = loadSkillFromFile(skillDir, skillFilePath, verbose, diagnostics)
    if (skill) {
      skills[skill.name] = skill
    }
  }

  return skills
}

/**
 * Gets the default skills directories to search.
 * Searches both .claude/skills and .agents/skills for Claude Code compatibility.
 *
 * Order (later overrides earlier):
 * - ~/.claude/skills/ (global Claude-compatible)
 * - ~/.agents/skills/ (global Codebuff)
 * - {cwd}/.claude/skills/ (project Claude-compatible)
 * - {cwd}/.agents/skills/ (project Codebuff)
 */
function getDefaultSkillsDirs(
  cwd: string,
  includeProjectSkills: boolean,
  homeDir: string | null | undefined,
  includeGlobalSkills: boolean,
): string[] {
  const home = includeGlobalSkills
    ? homeDir === undefined ? os.homedir() : homeDir
    : null
  const globalDirs = home === null ? [] : [
    // Global directories (Claude-compatible first, then Codebuff)
    path.join(home, '.claude', SKILLS_DIR_NAME),
    path.join(home, '.agents', SKILLS_DIR_NAME),
  ]
  if (!includeProjectSkills) return globalDirs
  return [
    ...globalDirs,
    // Project directories (Claude-compatible first, then Openbuff)
    path.join(cwd, '.claude', SKILLS_DIR_NAME),
    path.join(cwd, '.agents', SKILLS_DIR_NAME),
  ]
}

export type LoadSkillsOptions = {
  /** Working directory for project skills. Defaults to process.cwd() */
  cwd?: string
  /** Captured home directory. null disables home lookup; undefined retains standalone defaults. */
  homeDir?: string | null
  /** Include home skill directories. Defaults to true; false never resolves ambient home. */
  includeGlobalSkills?: boolean
  /** Optional specific skills directory path */
  skillsPath?: string
  /** Include project-local skill directories. Defaults to true for SDK compatibility. */
  includeProjectSkills?: boolean
  /** Whether to log errors during loading */
  verbose?: boolean
}

/**
 * Load skills from .agents/skills and .claude/skills directories.
 *
 * By default, searches for skills in (later overrides earlier):
 * - `~/.claude/skills/` (global, Claude Code compatible)
 * - `~/.agents/skills/` (global)
 * - `{cwd}/.claude/skills/` (project, Claude Code compatible)
 * - `{cwd}/.agents/skills/` (project, highest priority)
 *
 * Each skill must be in its own directory with a SKILL.md file:
 * - `.agents/skills/my-skill/SKILL.md`
 * - `.claude/skills/my-skill/SKILL.md`
 *
 * @param options.cwd - Working directory for project skills
 * @param options.skillsPath - Optional path to a specific skills directory
 * @param options.verbose - Whether to log errors during loading
 * @returns Record of skill definitions keyed by skill name
 *
 * @example
 * ```typescript
 * // Load from default locations
 * const skills = await loadSkills({ verbose: true })
 *
 * // Load from a specific directory
 * const skills = await loadSkills({ skillsPath: './my-skills' })
 *
 * // Access a skill
 * const gitReleaseSkill = skills['git-release']
 * console.log(gitReleaseSkill.description)
 * ```
 */
export type SkillsRegistrySnapshot = ExtensionRegistrySnapshot<SkillDefinition>

/**
 * Same discovery as {@link loadSkills}, but returns every candidate with its
 * scope, shadowed lower-precedence copies, and load diagnostics.
 */
export async function loadSkillsDetailed(
  options: LoadSkillsOptions = {},
): Promise<SkillsRegistrySnapshot> {
  const {
    cwd = process.cwd(),
    homeDir,
    includeGlobalSkills = true,
    skillsPath,
    includeProjectSkills = true,
    verbose = false,
  } = options

  const globalCount = includeGlobalSkills
    ? getDefaultSkillsDirs(cwd, false, homeDir, true).length
    : 0
  const skillsDirs = skillsPath
    ? [skillsPath]
    : getDefaultSkillsDirs(cwd, includeProjectSkills, homeDir, includeGlobalSkills)

  const diagnostics: ExtensionDiagnostic[] = []
  const candidates: ExtensionCandidate<SkillDefinition>[] = []
  skillsDirs.forEach((skillsDir, order) => {
    const scope: ExtensionScope =
      !skillsPath && order < globalCount ? 'global' : 'project'
    const dirSkills = discoverSkillsFromDirectory(skillsDir, verbose, diagnostics)
    for (const skill of Object.values(dirSkills)) {
      candidates.push({
        kind: 'skill',
        id: skill.name,
        scope,
        order,
        sourcePath: skill.filePath,
        value: skill,
      })
    }
  })

  return resolveExtensions('skill', candidates, diagnostics)
}

export async function loadSkills(
  options: LoadSkillsOptions = {},
): Promise<SkillsMap> {
  return toLegacyRecord(await loadSkillsDetailed(options))
}
