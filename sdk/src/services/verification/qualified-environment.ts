import { createHash } from 'node:crypto'
import path from 'node:path'

import type {
  ScopedExecutionEnvironment,
  ScrubbedEnvironment,
} from './qualified-types'

const CREDENTIAL_NAMES =
  /(?:api[_.-]?key|token|secret|passphrase|password|credential|oauth|cookie|session|bearer|private[_.-]?key)/i
const PROVIDER_PREFIX =
  /^(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE|OPENROUTER|AZURE|AWS|GCP|GH|GITHUB|CODEBUFF|OPENBUFF|CONTEXT7|AWS)_/i
/** Even a harmless-looking variable here can change parse/load semantics. */
const BLOCKED_EXECUTION_ENV = new Set([
  'LD_PRELOAD',
  'LD_AUDIT',
  'LD_LIBRARY_PATH',
  'LD_ORIGIN_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FALLBACK_LIBRARY_PATH',
  'LIBPATH',
  'SHLIB_PATH',
  'BASH_ENV',
  'ENV',
  'ENVFILE',
  'IFS',
  'CDPATH',
  'SHELLOPTS',
  'BASHOPTS',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_EXTRA_CA_CERTS',
  'NODE_REPL_EXTERNAL_MODULE',
  'NODE_COMPILE_CACHE',
  'BUN_OPTIONS',
  'BUN_CONFIG_USERCONFIG',
  'BUN_INSTALL',
  'DENO_DIR',
  'DENO_CERT',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONSTARTUP',
  'PYTHONINSPECT',
  'PYTHONUSERBASE',
  'PYTHONBREAKPOINT',
  'RUBYOPT',
  'RUBYLIB',
  'PERL5OPT',
  'PERL5LIB',
  'PERL5DB',
  'JAVA_TOOL_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'CLASSPATH',
  'DOTNET_STARTUP_HOOKS',
  'DOTNET_ADDITIONAL_DEPS',
  'PHP_INI_SCAN_DIR',
  'PHPRC',
  'LUA_PATH',
  'LUA_CPATH',
  'RUSTC_WRAPPER',
  'RUSTC_WORKSPACE_WRAPPER',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_SSH_COMMAND',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'SSH_AUTH_SOCK',
  'GPG_AGENT_INFO',
  'NPM_CONFIG_USERCONFIG',
])
const HOST_CONTROLLED_ENV = new Set([
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'OPENBUFF_VERIFICATION_SCRATCH',
  'OPENBUFF_VERIFICATION_RO_CACHE',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_TERMINAL_PROMPT',
  'GIT_CONFIG_GLOBAL',
])
const ALLOWED_AMBIENT = new Set([
  'LANG',
  'LC_ALL',
  'TZ',
  'TERM',
  'SYSTEMROOT',
  'COMSPEC',
])

export function isBlockedExecutionEnvironmentName(name: string): boolean {
  const normalized = name.toUpperCase()
  return (
    !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) ||
    CREDENTIAL_NAMES.test(name) ||
    PROVIDER_PREFIX.test(name) ||
    BLOCKED_EXECUTION_ENV.has(normalized) ||
    normalized.startsWith('DYLD_') ||
    /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(normalized) ||
    normalized.includes('__RESHARE') ||
    normalized.startsWith('BASH_FUNC_')
  )
}

function captureValue(
  name: string,
  value: string | undefined,
): string | undefined {
  if (value === undefined) return undefined
  if (
    typeof value !== 'string' ||
    value.includes('\0') ||
    Buffer.byteLength(value, 'utf8') > 16 * 1024
  ) {
    throw new Error(
      `Scoped environment value for ${name} exceeds its bounded text contract`,
    )
  }
  return value
}

/**
 * Do not blindly copy process.env. Ambient keys are selected from a small
 * non-secret semantic table; project/tool overrides are explicit host input.
 * Resource locations are always private scratch, not inherited from HOME/TMP.
 */
export function buildScrubbedVerificationEnv(
  baseEnv: NodeJS.ProcessEnv,
  scratchDir: string,
  readOnlyCacheDir?: string,
  extraEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  return buildScopedExecutionEnvironment({
    ambient: baseEnv,
    explicit: extraEnv ?? {},
    scratchDirectory: scratchDir,
    ...(readOnlyCacheDir !== undefined
      ? { readOnlyCacheDirectory: readOnlyCacheDir }
      : {}),
  }).env
}

export function buildScopedExecutionEnvironment(input: {
  ambient: Readonly<Record<string, string | undefined>>
  explicit: ScopedExecutionEnvironment
  scratchDirectory: string
  path?: string
  readOnlyCacheDirectory?: string
}): ScrubbedEnvironment {
  if (
    !path.isAbsolute(input.scratchDirectory) ||
    input.scratchDirectory.includes('\0')
  ) {
    throw new Error(
      'Qualified scratch environment requires an absolute private directory',
    )
  }
  if (
    input.readOnlyCacheDirectory !== undefined &&
    (!path.isAbsolute(input.readOnlyCacheDirectory) ||
      input.readOnlyCacheDirectory.includes('\0'))
  ) {
    throw new Error(
      'Qualified cache environment requires an absolute host-selected directory',
    )
  }
  const ambientExcluded = new Set<string>()
  const explicitExcluded = new Set<string>()
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(input.ambient)) {
    // Ambient resource locations and arbitrary flags are observations, never
    // executable environment selections. Only semantic locale/terminal data
    // crosses this boundary.
    if (!ALLOWED_AMBIENT.has(name) || isBlockedExecutionEnvironmentName(name)) {
      ambientExcluded.add(name)
      continue
    }
    try {
      const captured = captureValue(name, value)
      if (captured !== undefined) env[name] = captured
    } catch {
      ambientExcluded.add(name)
    }
  }

  const explicitPath = input.explicit.PATH
  if (
    input.path !== undefined &&
    explicitPath !== undefined &&
    input.path !== explicitPath
  ) {
    throw new Error('Qualified PATH selections must be coherent')
  }
  const selectedPath = input.path ?? explicitPath
  if (selectedPath !== undefined) {
    const capturedPath = captureValue('PATH', selectedPath)
    if (
      !capturedPath ||
      capturedPath
        .split(path.delimiter)
        .some((entry) => !path.isAbsolute(entry))
    ) {
      throw new Error('Qualified PATH must contain absolute locations only')
    }
    env.PATH = capturedPath
  }
  for (const [name, value] of Object.entries(input.explicit)) {
    if (name === 'PATH') continue
    const normalized = name.toUpperCase()
    if (
      HOST_CONTROLLED_ENV.has(normalized) ||
      isBlockedExecutionEnvironmentName(name)
    ) {
      explicitExcluded.add(name)
      continue
    }
    const captured = captureValue(name, value)
    if (captured !== undefined) env[name] = captured
  }

  env.HOME = path.join(input.scratchDirectory, 'home')
  env.TMPDIR = path.join(input.scratchDirectory, 'tmp')
  env.TMP = env.TMPDIR
  env.TEMP = env.TMPDIR
  env.OPENBUFF_VERIFICATION_SCRATCH = input.scratchDirectory
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  if (input.readOnlyCacheDirectory !== undefined) {
    env.OPENBUFF_VERIFICATION_RO_CACHE = input.readOnlyCacheDirectory
  }
  const orderedEntries = Object.entries(env).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  )
  const ordered: ScopedExecutionEnvironment = Object.freeze(
    Object.fromEntries(orderedEntries),
  )
  return Object.freeze({
    env: ordered,
    ambientExcluded: Object.freeze([...ambientExcluded].sort()),
    explicitExcluded: Object.freeze([...explicitExcluded].sort()),
    // Hash ordered name/value pairs so entries, not just concatenated values,
    // are bound to the observed environment identity.
    digest: createHash('sha256')
      .update(JSON.stringify(orderedEntries), 'utf8')
      .digest('hex'),
  })
}
