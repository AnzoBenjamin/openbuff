/**
 * CLI environment helper for dependency injection.
 *
 * This module provides CLI-specific env helpers that extend the base
 * process env with CLI-specific vars for terminal/IDE detection.
 */

import { resolve } from 'node:path'

import { getBaseEnv } from '@codebuff/common/env-process'

import type { CliEnv } from '../types/env'

/**
 * Get CLI environment values.
 * Composes from getBaseEnv() + CLI-specific vars.
 */
export const getCliEnv = (): CliEnv => ({
  ...getBaseEnv(),

  // Display server detection (Linux headless check)
  DISPLAY: process.env.DISPLAY,
  WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,

  // Terminal detection (for tmux/screen passthrough)
  OPENBUFF_WORKSPACE_HOST: process.env.OPENBUFF_WORKSPACE_HOST,
  OPENBUFF_ASCII: process.env.OPENBUFF_ASCII,
  OPENBUFF_WORKSPACE_LOCALE: process.env.OPENBUFF_WORKSPACE_LOCALE,
  TERM: process.env.TERM,
  TMUX: process.env.TMUX,
  STY: process.env.STY,

  // SSH/remote session detection
  SSH_CLIENT: process.env.SSH_CLIENT,
  SSH_TTY: process.env.SSH_TTY,
  SSH_CONNECTION: process.env.SSH_CONNECTION,

  // Terminal detection
  KITTY_WINDOW_ID: process.env.KITTY_WINDOW_ID,
  SIXEL_SUPPORT: process.env.SIXEL_SUPPORT,
  ZED_NODE_ENV: process.env.ZED_NODE_ENV,
  ZED_TERM: process.env.ZED_TERM,
  ZED_SHELL: process.env.ZED_SHELL,
  COLORTERM: process.env.COLORTERM,

  // VS Code family detection
  VSCODE_THEME_KIND: process.env.VSCODE_THEME_KIND,
  VSCODE_COLOR_THEME_KIND: process.env.VSCODE_COLOR_THEME_KIND,
  VSCODE_GIT_IPC_HANDLE: process.env.VSCODE_GIT_IPC_HANDLE,
  VSCODE_PID: process.env.VSCODE_PID,
  VSCODE_CWD: process.env.VSCODE_CWD,
  VSCODE_NLS_CONFIG: process.env.VSCODE_NLS_CONFIG,

  // Cursor editor detection
  CURSOR_PORT: process.env.CURSOR_PORT,
  CURSOR: process.env.CURSOR,

  // JetBrains IDE detection
  JETBRAINS_REMOTE_RUN: process.env.JETBRAINS_REMOTE_RUN,
  IDEA_INITIAL_DIRECTORY: process.env.IDEA_INITIAL_DIRECTORY,
  IDE_CONFIG_DIR: process.env.IDE_CONFIG_DIR,
  JB_IDE_CONFIG_DIR: process.env.JB_IDE_CONFIG_DIR,

  // Editor preferences
  VISUAL: process.env.VISUAL,
  EDITOR: process.env.EDITOR,
  CODEBUFF_CLI_EDITOR: process.env.CODEBUFF_CLI_EDITOR,
  CODEBUFF_EDITOR: process.env.CODEBUFF_EDITOR,

  // Theme preferences
  OPEN_TUI_THEME: process.env.OPEN_TUI_THEME,
  OPENBUFF_REDUCED_MOTION: process.env.OPENBUFF_REDUCED_MOTION,
  OPENTUI_THEME: process.env.OPENTUI_THEME,

  // Binary build configuration
  CODEBUFF_IS_BINARY: process.env.CODEBUFF_IS_BINARY,
  CODEBUFF_CLI_VERSION: process.env.CODEBUFF_CLI_VERSION,
  CODEBUFF_CLI_TARGET: process.env.CODEBUFF_CLI_TARGET,
  CODEBUFF_CLI_LEGACY_MACOS: process.env.CODEBUFF_CLI_LEGACY_MACOS,
  CODEBUFF_RG_PATH: process.env.CODEBUFF_RG_PATH,
  CODEBUFF_SCROLL_MULTIPLIER: process.env.CODEBUFF_SCROLL_MULTIPLIER,
  CODEBUFF_PERF_TEST: process.env.CODEBUFF_PERF_TEST,
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
  SystemRoot: process.env.SystemRoot,
  WINDIR: process.env.WINDIR,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  USERPROFILE: process.env.USERPROFILE,
  OPENBUFF_CONFIG_DIR: process.env.OPENBUFF_CONFIG_DIR,
  OPENBUFF_REPOSITORY_AUTHORITY_SOCKET: process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET,
  OPENBUFF_MEMORY_AUTHORITY: process.env.OPENBUFF_MEMORY_AUTHORITY,
  // Optional cap on the missing-output retry loop (maxMissingOutputRetries).
  OPENBUFF_MAX_MISSING_OUTPUT_RETRIES:
    process.env.OPENBUFF_MAX_MISSING_OUTPUT_RETRIES,
  // P1-T3 attach mode: target of a running `openbuff serve` to attach to.
  OPENBUFF_SERVE_SOCKET: process.env.OPENBUFF_SERVE_SOCKET,
  OPENBUFF_SERVE_TOKEN: process.env.OPENBUFF_SERVE_TOKEN,
  // P2-T7 dash mode: fallback auth token for `openbuff dash` when --token is
  // omitted (the CLI otherwise generates one and prints it to stderr).
  OPENBUFF_DASH_TOKEN: process.env.OPENBUFF_DASH_TOKEN,
})

/** Git plumbing inherits OS/config lookup and identity variables, not provider
 * credentials or arbitrary process overrides. Commit observes only the names
 * of inherited Git overrides so it can refuse instead of silently ignoring them. */
export function getGitCliEnvironment() {
  const { HOME, PATH, USERPROFILE, APPDATA, XDG_CONFIG_HOME, SystemRoot, WINDIR, TEMP, TMP } = getCliEnv()
  const { EMAIL, USER, LOGNAME } = process.env
  return {
    childEnv: { HOME, PATH, USERPROFILE, APPDATA, XDG_CONFIG_HOME, SystemRoot, WINDIR, TEMP, TMP, EMAIL, USER, LOGNAME },
    hasCommitOverrides: Object.keys(process.env).some(name =>
      /^GIT_(?:DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CONFIG(?:_.*)?|AUTHOR_.*|COMMITTER_.*|GRAFT_FILE|SHALLOW_FILE|ATTR_SOURCE|QUARANTINE_PATH|IMPLICIT_WORK_TREE)$/i.test(name)),
  }
}

/** Keep host-selected paths anchored to the invocation when opening a different project. */
export function getMemoryConfigEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...env,
    OPENBUFF_PROVIDER_CONFIG: env.OPENBUFF_PROVIDER_CONFIG
      ? resolve(env.OPENBUFF_PROVIDER_CONFIG)
      : undefined,
    OPENBUFF_CONFIG_DIR: env.OPENBUFF_CONFIG_DIR
      ? resolve(env.OPENBUFF_CONFIG_DIR)
      : undefined,
  }
}

export type MemoryAuthoritySelection = {
  requested: string
  effective: 'json-v1' | 'shadow-v2' | 'sqlite-v2-opt-in'
  reason?: 'invalid-authority'
}

export function getMemoryAuthoritySelection(
  raw = getCliEnv().OPENBUFF_MEMORY_AUTHORITY,
): MemoryAuthoritySelection {
  const requested = raw?.trim() || 'sqlite-v2-opt-in'
  if (
    requested === 'json-v1' ||
    requested === 'shadow-v2' ||
    requested === 'sqlite-v2-opt-in'
  ) {
    return { requested, effective: requested }
  }
  return {
    requested: requested.slice(0, 128),
    effective: 'json-v1',
    reason: 'invalid-authority',
  }
}

/**
 * Get the raw system process.env object.
 * Use this when you need to pass the full environment to subprocesses
 * or when you need to set environment variables at runtime.
 */
export const getSystemProcessEnv = (): NodeJS.ProcessEnv => process.env

/**
 * Whether an environment variable is set to a non-empty value. For UI
 * affordances like the provider picker's key-status hints; components must
 * read env presence through here, not process.env directly (the
 * env-architecture guard enforces it).
 */
export function isEnvVarSet(name: string): boolean {
  const value = getSystemProcessEnv()[name]
  return typeof value === 'string' && value.length > 0
}
