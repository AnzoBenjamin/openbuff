import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { devNull } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { TAG_QUERY_FILES } from '../../packages/code-map/src/languages'
import { LANGUAGE_WASM_FILES } from '../../packages/code-map/src/wasm-files'
import { makeLanguageFixture } from '../../test/fixtures/body/packed-language-assets-data'
import { sdkProductionNativeMembers } from './package-native'

export const sdkRoot = resolve(import.meta.dirname, '..')
export const repo = dirname(sdkRoot)
export const rgCells = [
  'arm64-darwin',
  'arm64-linux',
  'x64-darwin',
  'x64-linux',
  'x64-win32',
]
export const rgMember = (cell: string) =>
  `dist/vendor/ripgrep/${cell}/${cell.endsWith('-win32') ? 'rg.exe' : 'rg'}`
export const wasmFiles = ['tree-sitter.wasm', ...LANGUAGE_WASM_FILES]
export const docs = ['README.md', 'README.zh-CN.md', 'CHANGELOG.md', 'LICENSE']

/** npm 11 returns an array. npm 12 keys the same metadata by package name. */
export function sdkPackFilename(pack: unknown): string {
  assert(pack && typeof pack === 'object', 'Expected npm pack metadata')
  const name = '@openbuff/sdk'
  if (!Array.isArray(pack)) assert.deepEqual(Object.keys(pack), [name])
  const entries = Object.values(pack)
  assert.equal(entries.length, 1)
  const entry = entries[0]
  assert.equal(entry?.name, name)
  assert.match(entry.filename, /^openbuff-sdk-[\w.+-]+\.tgz$/)
  return entry.filename
}
export const baseRequiredMembers = [
  'package.json',
  'dist/index.cjs',
  'dist/index.mjs',
  'dist/index.d.ts',
  'dist/index.cjs.map',
  'dist/index.mjs.map',
  'dist/wasm/tree-sitter-manifest.json',
  ...wasmFiles.map((file) => `dist/wasm/${file}`),
  ...TAG_QUERY_FILES.map((file) => `dist/tree-sitter-queries/${file}`),
]
export const requiredMembers = [
  ...baseRequiredMembers,
  ...sdkProductionNativeMembers,
]

export function filesBelow(cwd: string, folder: string): string[] {
  return readdirSync(join(cwd, folder), { withFileTypes: true }).flatMap(
    (entry) => {
      const file = `${folder}/${entry.name}`
      if (entry.isDirectory()) return filesBelow(cwd, file)
      assert(entry.isFile(), `Unexpected link or special file: ${file}`)
      return [file]
    },
  )
}

export function sdkProbeEnvironment(work: string): NodeJS.ProcessEnv {
  const privateHome = join(work, 'home')
  const temp = join(work, 'tmp')
  mkdirSync(privateHome)
  mkdirSync(temp)
  return {
    npm_config_update_notifier: 'false',
    PATH: process.env.PATH ?? '', HOME: privateHome, XDG_CONFIG_HOME: privateHome,
    XDG_CACHE_HOME: privateHome, XDG_DATA_HOME: privateHome, XDG_STATE_HOME: privateHome,
    USERPROFILE: privateHome, APPDATA: privateHome, SystemRoot: process.env.SystemRoot,
    TMPDIR: temp, TMP: temp, TEMP: temp,
    OPENBUFF_CONFIG_DIR: privateHome, DO_NOT_TRACK: '1', OPENBUFF_TELEMETRY: '0',
    OPENBUFF_PROCESS_SUPERVISION: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull,
    GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
  }
}

export function sdkProbeRunner(env: NodeJS.ProcessEnv) {
  return (exe: string, args: string[], cwd: string, capture = false) => execFileSync(exe, args, {
    cwd, env, encoding: 'utf8', timeout: 240_000, maxBuffer: 16 * 1024 * 1024,
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : ['ignore', 'inherit', 'inherit'],
  })
}

export async function runSdkConsumerProbes({
  work,
  consumer,
  bundledRipgrep,
  runNode,
  requireProductionNative = true,
}: {
  work: string
  consumer: string
  bundledRipgrep: boolean
  runNode: (args: string[]) => void
  requireProductionNative?: boolean
}) {
  // Census roles in the checkout, but load and exercise the SDK only from the
  // package consumer. All Node probes, including the compiler, use that tree.
  const { createBase2 } = await import('../../agents/base2/base2')
  const { default: filePicker } =
    await import('../../agents/file-explorer/file-picker')
  const roles = [
    ...new Set([
      'base2',
      'base2-plan',
      'base2-execute-plan',
      'base2-fast',
      'base2-fast-no-validation',
      ...[
        createBase2('default'),
        createBase2('default', { planOnly: true }),
        createBase2('default', { executePlan: true }),
        createBase2('fast'),
        filePicker,
      ].flatMap((agent) => agent.spawnableAgents ?? []),
    ]),
  ].sort()
  const rolesFile = join(work, 'roles.json')
  writeFileSync(rolesFile, JSON.stringify(roles))
  const example = join(work, 'copied-example')
  mkdirSync(example)
  cpSync(join(repo, 'openbuff.json.example'), join(example, 'openbuff.json'))
  cpSync(join(repo, 'openbuff.d.example'), join(example, 'openbuff.d'), {
    recursive: true,
  })
  const languages = join(work, 'parser-project')
  const { rows } = makeLanguageFixture(languages)
  assert.equal(rows.length, LANGUAGE_WASM_FILES.length)
  const rowsFile = join(work, 'language-oracle.json')
  writeFileSync(rowsFile, JSON.stringify(rows))
  for (const file of [
    'packed-sdk-config-probe.mjs',
    'packed-language-assets-probe.cjs',
  ]) {
    cpSync(join(repo, 'test/fixtures/body', file), join(consumer, file))
  }
  cpSync(
    join(sdkRoot, 'scripts/fixtures/native-index-consumer.mjs'),
    join(consumer, 'native-index-consumer.mjs'),
  )
  for (const mode of ['cjs', 'esm'] as const) {
    runNode([
      'native-index-consumer.mjs',
      mode,
      join(work, `native-${mode}`),
      ...(requireProductionNative ? ['--production'] : []),
    ])
    runNode([
      'packed-sdk-config-probe.mjs',
      mode,
      example,
      join(work, `config-${mode}`),
      rolesFile,
      languages,
      rowsFile,
    ])
    const fixture = join(sdkRoot, 'test', `${mode}-compatibility`)
    const test = `imports.${mode === 'cjs' ? 'cjs' : 'mjs'}`
    cpSync(join(fixture, 'test-imports.js'), join(consumer, test))
    runNode([test])
    const types = `compat-${mode}.ts`
    cpSync(join(fixture, 'test-types.ts'), join(consumer, types))
    runNode([
      'node_modules/typescript/lib/tsc.js',
      '--noEmit',
      '--skipLibCheck',
      '--target',
      'ES2022',
      '--typeRoots',
      './node_modules/@types',
      '--types',
      'node',
      ...(mode === 'cjs'
        ? ['--module', 'CommonJS', '--moduleResolution', 'node']
        : ['--module', 'ESNext', '--moduleResolution', 'bundler']),
      types,
    ])
  }
  const publicConsumer = join(consumer, 'public-consumer.mts')
  cpSync(
    join(sdkRoot, 'scripts/fixtures/custom-tool-consumer.ts'),
    publicConsumer,
  )
  const publicProbe = readFileSync(
    join(sdkRoot, 'scripts/verify-public-declarations.ts'),
    'utf8',
  )
  const compiled = new Bun.Transpiler({ loader: 'ts' }).transformSync(
    publicProbe,
  )
  writeFileSync(
    join(consumer, 'public-declarations.mjs'),
    compiled +
      '\nverifyPublicDeclarations(process.argv[2], process.argv[3], true);\n',
  )
  runNode([
    'public-declarations.mjs',
    publicConsumer,
    join(consumer, 'node_modules/@openbuff/sdk/dist/index.d.ts'),
  ])

  if (bundledRipgrep) {
    cpSync(
      join(sdkRoot, 'test/ripgrep-bundling/test-ripgrep.js'),
      join(consumer, 'ripgrep.mjs'),
    )
    runNode(['ripgrep.mjs'])
  }
  return { routedRoles: roles.length, languages: rows.length }
}
