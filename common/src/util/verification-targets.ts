import { LANGUAGE_CAPABILITY_MANIFEST_VERSION } from './language-capability-manifest'
import {
  LANGUAGE_CAPABILITY_REGISTRY,
  SUPPORTED_LANGUAGE_IDS,
  type SupportedLanguageId,
} from './language-capabilities'
import { getSourceLanguageIdentityForPath, type LspDocumentLanguageId } from './language-profiles'

export const VERIFICATION_TARGET_MANIFEST_VERSION = 1

export type VerificationTargetNamespace =
  | 'language'
  | 'schema'
  | 'hardware'
  | 'model'
  | 'artifact'
  | 'infrastructure'
  | 'database'
  | 'config'

export type VerificationTargetOperation =
  | 'parse'
  | 'query'
  | 'navigation'
  | 'refactor'
  | 'diagnostics'
  | 'build'
  | 'test'
  | 'joinedValidation'
  | 'inspect'
  | 'generate'
  | 'consume'
  | 'proof'
  | 'replay'
  | 'measurement'
  | 'compatibility'
  | 'rehearsal'

export type VerificationToolPrerequisite = Readonly<{
  tool: string
  displayName: string
  minVersion?: string
  maxExclusiveVersion?: string
}>

export type VerificationTargetDescriptor = Readonly<{
  id: string
  namespace: VerificationTargetNamespace
  dialect?: string
  acceptedSuffixes: readonly string[]
  manifestNames: readonly string[]
  rootMarkers: readonly string[]
  operations: readonly VerificationTargetOperation[]
  prerequisites: readonly VerificationToolPrerequisite[]
  languageId?: SupportedLanguageId
  documentLanguageId?: LspDocumentLanguageId
  /** Discovery-only aliases require an explicit profile or marker; no LSP is implied. */
  explicitOnly?: boolean
}>

const editorOperations = [
  'parse', 'query', 'navigation', 'refactor',
  'diagnostics', 'build', 'test', 'joinedValidation',
] as const

function editorDescriptor(languageId: SupportedLanguageId): VerificationTargetDescriptor {
  const capability = LANGUAGE_CAPABILITY_REGISTRY[languageId]
  return Object.freeze({
    id: `editor.${languageId}`,
    namespace: 'language' as const,
    acceptedSuffixes: capability.extensions,
    manifestNames: capability.manifestNames,
    rootMarkers: capability.manifestNames,
    operations: editorOperations,
    prerequisites: Object.freeze(capability.toolSpecs?.flatMap((spec) => {
      const minVersion = 'minVersion' in spec && typeof spec.minVersion === 'string' ? spec.minVersion : undefined
      return minVersion ? [{ tool: spec.argv[0]!, displayName: spec.argv[0]!, minVersion }] : []
    }) ?? []),
    languageId,
  })
}

const profiles = [
  { id: 'language.rust', namespace: 'language', acceptedSuffixes: ['.rs'], manifestNames: [], rootMarkers: ['Cargo.toml'], operations: ['inspect', 'generate', 'build', 'test'], prerequisites: [{ tool: 'cargo', displayName: 'Cargo' }], explicitOnly: true },
  { id: 'language.typescript', namespace: 'language', acceptedSuffixes: [], manifestNames: ['package.json'], rootMarkers: ['package.json', 'tsconfig.json'], operations: ['build', 'test', 'consume'], prerequisites: [{ tool: 'bun', displayName: 'Bun' }], explicitOnly: true },
  { id: 'language.python', namespace: 'language', acceptedSuffixes: [], manifestNames: ['pyproject.toml'], rootMarkers: ['pyproject.toml', 'setup.py'], operations: ['build', 'test', 'consume'], prerequisites: [{ tool: 'python3', displayName: 'Python' }], explicitOnly: true },
  { id: 'language.go', namespace: 'language', acceptedSuffixes: [], manifestNames: ['go.mod'], rootMarkers: ['go.mod'], operations: ['build', 'test'], prerequisites: [{ tool: 'go', displayName: 'Go toolchain' }], explicitOnly: true },
  { id: 'language.beam.erlang', namespace: 'language', acceptedSuffixes: ['.erl', '.hrl'], manifestNames: ['rebar.config'], rootMarkers: ['rebar.config'], operations: ['build', 'test', 'measurement'], prerequisites: [{ tool: 'erl', displayName: 'Erlang VM' }] },
  { id: 'language.beam.elixir', namespace: 'language', acceptedSuffixes: ['.ex', '.exs'], manifestNames: ['mix.exs'], rootMarkers: ['mix.exs'], operations: ['build', 'test', 'measurement'], prerequisites: [{ tool: 'elixir', displayName: 'Elixir VM' }] },
  { id: 'language.haskell', namespace: 'language', acceptedSuffixes: ['.hs'], manifestNames: ['cabal.project', 'stack.yaml'], rootMarkers: ['cabal.project', 'stack.yaml'], operations: ['diagnostics', 'build', 'test', 'generate'], prerequisites: [{ tool: 'ghc', displayName: 'Glasgow Haskell Compiler' }] },
  { id: 'language.zig', namespace: 'language', acceptedSuffixes: ['.zig'], manifestNames: ['build.zig'], rootMarkers: ['build.zig'], operations: ['inspect', 'build', 'test', 'compatibility'], prerequisites: [{ tool: 'zig', displayName: 'Zig compiler' }] },
  { id: 'language.julia', namespace: 'language', acceptedSuffixes: ['.jl'], manifestNames: ['Project.toml'], rootMarkers: ['Project.toml'], operations: ['diagnostics', 'test', 'measurement'], prerequisites: [{ tool: 'julia', displayName: 'Julia runtime' }] },
  { id: 'language.c', namespace: 'language', acceptedSuffixes: [], manifestNames: [], rootMarkers: [], operations: ['build', 'test', 'consume'], prerequisites: [{ tool: 'cc', displayName: 'C compiler' }], explicitOnly: true },
  { id: 'hardware.verilog', namespace: 'hardware', acceptedSuffixes: ['.v', '.vh'], manifestNames: [], rootMarkers: [], operations: ['diagnostics', 'test', 'replay'], prerequisites: [{ tool: 'iverilog', displayName: 'Icarus Verilog' }] },
  { id: 'hardware.systemverilog', namespace: 'hardware', acceptedSuffixes: ['.sv', '.svh'], manifestNames: [], rootMarkers: [], operations: ['diagnostics', 'test', 'replay'], prerequisites: [{ tool: 'verilator', displayName: 'Verilator' }] },
  { id: 'hardware.vhdl', namespace: 'hardware', acceptedSuffixes: ['.vhd', '.vhdl'], manifestNames: [], rootMarkers: [], operations: ['diagnostics', 'test', 'replay'], prerequisites: [{ tool: 'ghdl', displayName: 'GHDL' }] },
  { id: 'hardware.cuda', namespace: 'hardware', acceptedSuffixes: ['.cu', '.cuh'], manifestNames: ['CMakeLists.txt'], rootMarkers: ['CMakeLists.txt'], operations: ['build', 'test', 'measurement'], prerequisites: [{ tool: 'nvcc', displayName: 'CUDA compiler' }] },
  { id: 'scientific.matlab', namespace: 'hardware', acceptedSuffixes: ['.m'], manifestNames: [], rootMarkers: [], operations: ['test', 'measurement'], prerequisites: [{ tool: 'matlab', displayName: 'MATLAB runtime' }] },
  { id: 'shader.generic', namespace: 'hardware', acceptedSuffixes: ['.wgsl', '.glsl', '.hlsl', '.metal', '.shader'], manifestNames: [], rootMarkers: [], operations: ['diagnostics', 'inspect'], prerequisites: [] },
  { id: 'game.godot', namespace: 'config', acceptedSuffixes: ['.tscn', '.tres'], manifestNames: ['project.godot'], rootMarkers: ['project.godot'], operations: ['inspect', 'refactor', 'test'], prerequisites: [{ tool: 'godot', displayName: 'Godot Engine' }] },
  { id: 'schema.protobuf', namespace: 'schema', acceptedSuffixes: ['.proto'], manifestNames: ['buf.yaml', 'buf.gen.yaml'], rootMarkers: ['buf.yaml', 'buf.gen.yaml'], operations: ['diagnostics', 'generate', 'compatibility'], prerequisites: [{ tool: 'protoc', displayName: 'Protocol Buffers compiler' }] },
  { id: 'schema.graphql', namespace: 'schema', acceptedSuffixes: ['.graphql', '.gql'], manifestNames: ['graphql.config.yml', 'graphql.config.yaml'], rootMarkers: ['graphql.config.yml', 'graphql.config.yaml'], operations: ['diagnostics', 'generate', 'compatibility'], prerequisites: [] },
  { id: 'schema.openapi', namespace: 'schema', acceptedSuffixes: ['openapi.json', 'openapi.yaml', 'openapi.yml'], manifestNames: ['openapi.json', 'openapi.yaml', 'openapi.yml'], rootMarkers: [], operations: ['diagnostics', 'generate', 'compatibility'], prerequisites: [] },
  { id: 'schema.json-schema', namespace: 'schema', acceptedSuffixes: ['.schema.json'], manifestNames: [], rootMarkers: [], operations: ['diagnostics', 'generate', 'compatibility', 'consume'], prerequisites: [] },
  { id: 'schema.wit', namespace: 'schema', acceptedSuffixes: ['.wit'], manifestNames: ['wit.toml'], rootMarkers: ['wit.toml'], operations: ['diagnostics', 'generate', 'compatibility', 'consume'], prerequisites: [] },
  { id: 'database.sql', namespace: 'database', acceptedSuffixes: ['.sql'], manifestNames: ['migrations'], rootMarkers: ['migrations'], operations: ['diagnostics', 'test', 'rehearsal'], prerequisites: [] },
  { id: 'model.lean', namespace: 'model', acceptedSuffixes: ['.lean'], manifestNames: ['lakefile.toml', 'lean-toolchain'], rootMarkers: ['lakefile.toml', 'lean-toolchain'], operations: ['diagnostics', 'proof'], prerequisites: [{ tool: 'lake', displayName: 'Lake / Lean' }] },
  { id: 'model.coq', namespace: 'model', acceptedSuffixes: ['.v'], manifestNames: ['_CoqProject'], rootMarkers: ['_CoqProject'], operations: ['diagnostics', 'proof'], prerequisites: [{ tool: 'coqc', displayName: 'Coq compiler' }] },
  { id: 'model.dafny', namespace: 'model', acceptedSuffixes: ['.dfy'], manifestNames: ['dfyconfig.toml'], rootMarkers: ['dfyconfig.toml'], operations: ['diagnostics', 'proof'], prerequisites: [{ tool: 'dafny', displayName: 'Dafny verifier' }] },
  { id: 'model.tla-plus', namespace: 'model', acceptedSuffixes: ['.tla'], manifestNames: ['tlc.cfg'], rootMarkers: ['tlc.cfg'], operations: ['diagnostics', 'proof', 'replay'], prerequisites: [{ tool: 'tlc', displayName: 'TLC model checker' }] },
  { id: 'model.alloy', namespace: 'model', acceptedSuffixes: ['.als'], manifestNames: [], rootMarkers: [], operations: ['diagnostics', 'proof', 'inspect'], prerequisites: [{ tool: 'alloy', displayName: 'Alloy analyzer' }] },
  { id: 'model.datalog', namespace: 'model', acceptedSuffixes: ['.dl'], manifestNames: ['souffle.config'], rootMarkers: ['souffle.config'], operations: ['diagnostics', 'query', 'proof'], prerequisites: [{ tool: 'souffle', displayName: 'Souffle Datalog engine' }] },
  { id: 'trace.hardware', namespace: 'artifact', acceptedSuffixes: ['.vcd', '.fst', '.ghw'], manifestNames: [], rootMarkers: [], operations: ['inspect', 'replay', 'compatibility'], prerequisites: [] },
  { id: 'trace.general', namespace: 'artifact', acceptedSuffixes: ['.trace.jsonl', '.events.jsonl'], manifestNames: [], rootMarkers: [], operations: ['inspect', 'replay'], prerequisites: [] },
  { id: 'artifact.webassembly', namespace: 'artifact', acceptedSuffixes: ['.wasm'], manifestNames: [], rootMarkers: [], operations: ['inspect', 'consume', 'compatibility'], prerequisites: [] },
  { id: 'artifact.native', namespace: 'artifact', acceptedSuffixes: ['.o', '.a', '.so', '.dylib', '.dll', '.exe'], manifestNames: [], rootMarkers: [], operations: ['inspect', 'compatibility'], prerequisites: [] },
  { id: 'artifact.jvm', namespace: 'artifact', acceptedSuffixes: ['.class', '.jar'], manifestNames: [], rootMarkers: [], operations: ['inspect', 'compatibility'], prerequisites: [] },
  { id: 'artifact.dotnet', namespace: 'artifact', acceptedSuffixes: ['.assembly.dll'], manifestNames: [], rootMarkers: [], operations: ['inspect', 'compatibility'], prerequisites: [] },
  { id: 'artifact.beam', namespace: 'artifact', acceptedSuffixes: ['.beam'], manifestNames: [], rootMarkers: [], operations: ['inspect', 'compatibility'], prerequisites: [] },
  { id: 'config.cmake', namespace: 'config', acceptedSuffixes: [], manifestNames: ['CMakeLists.txt', 'CMakePresets.json'], rootMarkers: ['CMakeLists.txt', 'CMakePresets.json'], operations: ['diagnostics', 'build', 'test'], prerequisites: [{ tool: 'cmake', displayName: 'CMake' }] },
  { id: 'config.dockerfile', namespace: 'config', acceptedSuffixes: ['Dockerfile'], manifestNames: ['Dockerfile'], rootMarkers: ['Dockerfile'], operations: ['diagnostics', 'inspect'], prerequisites: [] },
  { id: 'config.compose', namespace: 'config', acceptedSuffixes: ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'], manifestNames: [], rootMarkers: [], operations: ['diagnostics', 'inspect'], prerequisites: [] },
  { id: 'config.kubernetes', namespace: 'infrastructure', acceptedSuffixes: [], manifestNames: ['kustomization.yaml', 'kustomization.yml'], rootMarkers: ['kustomization.yaml', 'kustomization.yml'], operations: ['diagnostics', 'inspect'], prerequisites: [], explicitOnly: true },
  { id: 'config.terraform', namespace: 'infrastructure', acceptedSuffixes: ['.tf', '.tfvars'], manifestNames: [], rootMarkers: ['.terraform.lock.hcl'], operations: ['diagnostics', 'inspect'], prerequisites: [{ tool: 'terraform', displayName: 'Terraform' }] },
  { id: 'config.latex', namespace: 'config', acceptedSuffixes: ['.tex', '.bib'], manifestNames: ['latexmkrc'], rootMarkers: ['latexmkrc'], operations: ['build', 'inspect'], prerequisites: [{ tool: 'latexmk', displayName: 'latexmk' }] },
] as const satisfies readonly (Omit<VerificationTargetDescriptor, 'namespace'> & { namespace: VerificationTargetNamespace })[]

export const VERIFICATION_TARGET_LIST: readonly VerificationTargetDescriptor[] = Object.freeze([
  ...SUPPORTED_LANGUAGE_IDS.map(editorDescriptor),
  ...profiles.map((profile) => Object.freeze(profile as VerificationTargetDescriptor)),
])

export const VERIFICATION_TARGET_DESCRIPTORS: Readonly<Record<string, VerificationTargetDescriptor>> =
  Object.freeze(Object.fromEntries(VERIFICATION_TARGET_LIST.map((descriptor) => [descriptor.id, descriptor])))

export type VerificationTargetSupportManifest = Readonly<{
  schemaVersion: typeof VERIFICATION_TARGET_MANIFEST_VERSION
  legacyLanguageManifestVersion: typeof LANGUAGE_CAPABILITY_MANIFEST_VERSION
  targets: readonly VerificationTargetDescriptor[]
}>

export function buildVerificationTargetSupportManifest(): VerificationTargetSupportManifest {
  return Object.freeze({
    schemaVersion: VERIFICATION_TARGET_MANIFEST_VERSION,
    legacyLanguageManifestVersion: LANGUAGE_CAPABILITY_MANIFEST_VERSION,
    targets: VERIFICATION_TARGET_LIST,
  })
}

/** Match complete suffixes only. Unknown inputs stay unclassified. */
export function descriptorsForTargetPath(filePath: string): readonly VerificationTargetDescriptor[] {
  const normalizedPath = filePath.replace(/\\/g, '/')
  const normalized = normalizedPath.toLowerCase()
  const basename = normalizedPath.slice(normalizedPath.lastIndexOf('/') + 1)
  return Object.freeze(VERIFICATION_TARGET_LIST.filter((descriptor) =>
    !descriptor.explicitOnly &&
    (descriptor.acceptedSuffixes.some((suffix) => normalized.endsWith(suffix.toLowerCase())) ||
      descriptor.manifestNames.includes(basename)),
  ))
}

export function verificationTargetDescriptor(id: string): VerificationTargetDescriptor | undefined {
  return Object.hasOwn(VERIFICATION_TARGET_DESCRIPTORS, id) ? VERIFICATION_TARGET_DESCRIPTORS[id] : undefined
}

export function targetOperationSupport(
  descriptor: VerificationTargetDescriptor,
  operation: VerificationTargetOperation,
): Readonly<{ supported: true } | { supported: false; reason: string }> {
  return descriptor.operations.includes(operation)
    ? { supported: true }
    : { supported: false, reason: `${operation} is not declared for verification target "${descriptor.id}".` }
}

/** Editor grammar mapping is explicit; model/artifact support never invents an LSP ID. */
export function editorLanguageForVerificationTarget(path: string) {
  return getSourceLanguageIdentityForPath(path)
}

for (const descriptor of VERIFICATION_TARGET_LIST) {
  if (!descriptor.id || descriptor.operations.length === 0) {
    throw new Error(`Verification target "${descriptor.id}" has no declared operations.`)
  }
}
