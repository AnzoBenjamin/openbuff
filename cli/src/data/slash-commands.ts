import { CHATGPT_OAUTH_ENABLED } from '@codebuff/common/constants/chatgpt-oauth'
import { detectEngineProfiles } from '@codebuff/common/util/engine-profiles'
import { getGameDevSlashCommands } from '@codebuff/common/util/game-dev-presets'
import { AGENT_MODES } from '../utils/constants'

import type { FileTreeNode } from '@codebuff/common/util/file'
import type { SkillsMap } from '@codebuff/common/types/skill'

export interface SlashCommand {
  id: string
  label: string
  description: string
  aliases?: string[]
  /**
   * If true, this command can be invoked without a leading slash when the
   * input matches the command id exactly (no arguments).
   */
  implicitCommand?: boolean
  /**
   * If set, selecting this command inserts this text into the input field
   * instead of executing a command. Useful for agent shortcuts.
   */
  insertText?: string
}

// Generate mode commands from the AGENT_MODES constant.
const MODE_COMMANDS: SlashCommand[] = AGENT_MODES.map((mode) => ({
  id: `mode:${mode.toLowerCase()}`,
  label: `mode:${mode.toLowerCase()}`,
  description: `Switch to ${mode} mode`,
  aliases: [`model:${mode.toLowerCase()}`],
}))

const ALL_SLASH_COMMANDS: SlashCommand[] = [
  {
    id: 'info',
    label: 'info',
    description: 'Show CLI diagnostic information (version, workspace, auth)',
    aliases: ['status'],
  },
  {
    id: 'context',
    label: 'context',
    description:
      'Show the context token budget and the instruction files in effect',
    aliases: ['ctx'],
  },
  {
    id: 'usage',
    label: 'usage',
    description: 'Inspect observed session tokens, cache reads, known costs and unknown coverage',
  },
  {
    id: 'files',
    label: 'files',
    description: 'Browse local project directories and inspect read-only file captures',
  },
  {
    id: 'workspace',
    label: 'workspace',
    description: 'Navigate worktree sessions, agent activity, inbox and jobs',
  },
  {
    id: 'extensions',
    label: 'extensions',
    description: 'Manage skills and MCP servers: enable, grant tools, probe health (F9)',
    aliases: ['skills', 'mcp'],
  },
  {
    id: 'jobs',
    label: 'jobs',
    description: 'Inspect and stop background processes owned by this workspace and host',
  },
  {
    id: 'compact',
    label: 'compact',
    description:
      'Summarize the conversation to free context; /compact [focus] keeps that focus',
  },
  {
    id: 'doctor',
    label: 'doctor',
    description:
      'Diagnose provider, trust, agent, skill, and MCP configuration',
    aliases: ['diagnose'],
  },
  {
    id: 'index',
    label: 'index',
    description: 'Show status, refresh the index, or explain retrieval results',
  },
  {
    id: 'memory',
    label: 'memory',
    description:
      'Inspect, query, audit migrations, export, or maintain project memory',
    aliases: ['mem'],
  },
  {
    id: 'help',
    label: 'help',
    description: 'Display keyboard shortcuts and the local command directory',
    aliases: ['h', '?'],
    implicitCommand: true,
  },
  ...(CHATGPT_OAUTH_ENABLED
    ? [
        {
          id: 'connect',
          label: 'connect',
          description: 'Connect your ChatGPT account',
          aliases: ['connect:chatgpt', 'chatgpt'],
        },
      ]
    : []),

  {
    id: 'init',
    label: 'init',
    description: 'Create a starter knowledge.md file',
    implicitCommand: true,
  },
  {
    id: 'setup',
    label: 'setup',
    description: 'Set up credentials, a model, and a reviewed provider configuration destination',
  },
  {
    id: 'models',
    label: 'models',
    description: 'Show or configure mode, agent, and model routing',
  },
  {
    id: 'provider',
    label: 'provider',
    description: 'Status, credentials, accounts, named routes, and catalog checks',
  },
  {
    id: 'permissions',
    label: 'permissions',
    description: 'Command approvals: balanced, strict, or allow-all',
    aliases: ['approvals'],
  },
  {
    id: 'undo',
    label: 'undo',
    description:
      'Undo the last conversation/message history change (files are unchanged)',
  },
  {
    id: 'redo',
    label: 'redo',
    description:
      'Redo the most recent conversation/message history change (files are unchanged)',
  },
  {
    id: 'interview',
    label: 'interview',
    description:
      'AI asks a series of questions to flesh out request into a spec',
  },
  {
    id: 'plans',
    label: 'plans',
    description: 'List durable plan sessions and their progress',
    aliases: ['plan-ls'],
  },
  {
    id: 'plan-use',
    label: 'plan-use',
    description: 'Choose the active durable plan session: /plan-use <slug>',
    aliases: ['plan-active', 'use-plan'],
  },
  {
    id: 'plan-timeline',
    label: 'plan-timeline',
    description: 'Inspect a durable plan event timeline: /plan-timeline <slug>',
    aliases: ['tl'],
  },
  {
    id: 'resume-plan',
    label: 'resume-plan',
    description: 'Resume a durable plan session from STATUS.md / PLAN.md',
    aliases: ['rp'],
  },
  {
    id: 'update-plan',
    label: 'update-plan',
    description: 'Revise durable plan artifacts based on current reality',
    aliases: ['up'],
  },
  {
    id: 'plan-status',
    label: 'plan-status',
    description: 'Report concise status from durable plan artifacts',
    aliases: ['ps'],
  },
  {
    id: 'plan-artifact',
    label: 'plan-artifact',
    description:
      'Read local artifact pages: <slug> <PLAN.md|STATUS.md|SPEC.md|LESSONS.md> [--page <n>]',
  },
  {
    id: 'lessons',
    label: 'lessons',
    description: 'Create or update LESSONS.md for a durable plan session',
    aliases: ['lesson'],
  },
  {
    id: 'review',
    label: 'review',
    description: 'Read-only static review of a Git comparison (/review --base <ref>)',
  },
  {
    id: 'new',
    label: 'new',
    description: 'Clear the conversation history and start a new chat',
    aliases: ['n', 'clear', 'c', 'reset'],
    implicitCommand: true,
  },
  {
    id: 'history',
    label: 'history',
    description: 'Browse and resume past conversations',
    aliases: ['chats'],
  },
  {
    id: 'prompts',
    label: 'prompts',
    description: 'Fuzzy search past prompts',
    aliases: ['prompt-search'],
  },
  {
    id: 'agent:general',
    label: 'agent:general',
    description: 'Spawn the general agent to help solve complex problems',
    insertText: '@general-agent ',
  },
  {
    id: 'feedback',
    label: 'feedback',
    description:
      'Save explicit feedback locally or export it: /feedback <text>',
    aliases: ['bug', 'report'],
  },
  {
    id: 'bash',
    label: 'bash',
    description: 'Enter bash mode ("!" at beginning enters bash mode)',
    aliases: ['!'],
  },
  {
    id: 'diff',
    label: 'diff',
    description: 'Show unstaged git diff for the current project',
  },
  {
    id: 'captured-changes',
    label: 'captured-changes',
    description: 'Inspect retained agent diffs and mutation receipts',
  },
  {
    id: 'git-status',
    label: 'git-status',
    description: 'Print short Git status using the existing command path',
  },
  {
    id: 'changes',
    label: 'changes',
    description: 'Browse current local Git changes; /changes <args> keeps short status output',
  },
  {
    id: 'image',
    label: 'image',
    description: 'Attach an image file (or Ctrl+V to paste from clipboard)',
    aliases: ['img'],
  },
  ...MODE_COMMANDS,
  // {
  //   id: 'publish',
  //   label: 'publish',
  //   description: 'Publish agents to the agent store',
  // },
  {
    id: 'update',
    label: 'update',
    description: 'Check staged CLI update status (restart to apply)',
    aliases: ['upgrade', 'check-update'],
  },
  {
    id: 'theme:toggle',
    label: 'theme:toggle',
    description: 'Toggle between light and dark mode',
  },
  {
    id: 'detach',
    label: 'detach',
    description:
      'Detach from the attached session (it keeps running); /attach reattaches',
  },
  {
    id: 'attach',
    label: 'attach',
    description: 'Reattach to the last detached session',
  },
  {
    id: 'undo-turn',
    label: 'undo-turn',
    description: 'Preview tracked-file restore to the previous turn snapshot',
  },
  {
    id: 'restore',
    label: 'restore',
    description:
      'Preview a turn snapshot; restore requires its exact displayed apply action',
  },
  {
    id: 'bisect-turn',
    label: 'bisect-turn',
    description:
      'Find the first turn snapshot that breaks the test suite (git-based)',
  },
  {
    id: 'exit',
    label: 'exit',
    description: 'Quit the CLI',
    aliases: ['quit', 'q'],
    implicitCommand: true,
  },
]

export const SLASH_COMMANDS = ALL_SLASH_COMMANDS

/** Shared local help reference; insertion-only shortcuts never pretend to execute. */
export function formatCommandDirectory(): string {
  return [
    'Openbuff command directory',
    'Use /<command> in the composer. Some commands submit agent prompts; insertion-only shortcuts are marked below.',
    '',
    ...SLASH_COMMANDS.map((command) =>
      [
        `/${command.id}${command.aliases?.length ? ` (aliases: ${command.aliases.map((alias) => `/${alias}`).join(', ')})` : ''}`,
        `  ${command.description}`,
        ...(command.insertText
          ? [`  Inserts into the composer only: ${command.insertText}`]
          : []),
      ].join('\n'),
    ),
  ].join('\n\n')
}

export const SLASHLESS_COMMAND_IDS = new Set(
  SLASH_COMMANDS.filter((cmd) => cmd.implicitCommand).map((cmd) =>
    cmd.id.toLowerCase(),
  ),
)

/** Maximum description length for skill commands in the slash menu */
const SKILL_MENU_DESCRIPTION_MAX_LENGTH = 50

function truncateDescription(description: string): string {
  if (description.length <= SKILL_MENU_DESCRIPTION_MAX_LENGTH) {
    return description
  }
  return description.slice(0, SKILL_MENU_DESCRIPTION_MAX_LENGTH - 1) + '…'
}

/**
 * Returns SLASH_COMMANDS merged with skill commands and (optionally)
 * game-dev task preset commands detected from the project file tree.
 * Skills become slash commands that users can invoke directly.
 * Game-dev presets appear when the file tree matches a supported engine
 * (Unity, Godot, Unreal, Bevy).
 */
export function getSlashCommandsWithSkills(
  skills: SkillsMap,
  fileTree?: FileTreeNode[],
): SlashCommand[] {
  const skillCommands: SlashCommand[] = Object.values(skills).map((skill) => ({
    id: `skill:${skill.name}`,
    label: `skill:${skill.name}`,
    description: truncateDescription(skill.description),
  }))

  // Detect game engine profiles and merge game-dev preset commands.
  // Only add commands for engines detected in the file tree.
  const gameDevCommands: SlashCommand[] = fileTree
    ? getGameDevSlashCommands(
        detectEngineProfiles(fileTree).map((p) => p.id),
      ).map((preset) => ({
        id: preset.id,
        label: preset.label,
        description: truncateDescription(preset.description),
        insertText: preset.insertText,
      }))
    : []

  return [...SLASH_COMMANDS, ...skillCommands, ...gameDevCommands]
}
