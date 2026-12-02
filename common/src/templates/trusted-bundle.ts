import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import { isGeneratorFunction } from './trusted-handle-steps'

/**
 * Content-addressed transport for trusted, locally authored agent modules.
 *
 * Source text cannot carry imported helpers or module constants, and a
 * process-local reference does not cross a process boundary. A trusted bundle
 * is the agent entrypoint plus every dependency it imports, built once into a
 * single ES module that is stored under the sha256 of its exact bytes. A
 * template carries only that hash and the export to use, never a path.
 *
 * The consumer derives the file location from its own configured store and the
 * hash, reads the bytes, and refuses to load anything whose hash differs. The
 * store directory is therefore the trust root: it must be private to the user
 * that runs the agents, which is also the trust assumption for local agents
 * themselves. A bundle fixes code, not state. Mutable module state, host I/O
 * and nondeterminism inside the generator are still outside what a hash can
 * say, so this carries no claim that continuing a run is safe.
 */
export type TrustedBundleRef = {
  /** sha256 (lowercase hex) of the exact bundle bytes. */
  sha256: string
  /** Export of the bundle that is the agent definition; its `handleSteps` runs. */
  exportName: string
}

export type TrustedBundleErrorCode =
  | 'bundle_ref_invalid'
  | 'bundle_missing'
  | 'bundle_too_large'
  | 'bundle_hash_mismatch'
  | 'bundle_load_failed'
  | 'bundle_export_invalid'

export class TrustedBundleError extends Error {
  constructor(
    readonly code: TrustedBundleErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`)
    this.name = 'TrustedBundleError'
  }
}

const SHA256 = /^[0-9a-f]{64}$/
const EXPORT_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/
export const MAX_TRUSTED_BUNDLE_BYTES = 16 * 1024 * 1024

export function isTrustedBundleRef(value: unknown): value is TrustedBundleRef {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  return (
    keys.length === 2 &&
    typeof record.sha256 === 'string' &&
    SHA256.test(record.sha256) &&
    typeof record.exportName === 'string' &&
    EXPORT_NAME.test(record.exportName)
  )
}

/** Where a project keeps its bundles unless the host configures another store. */
export function defaultTrustedBundleStore(projectRoot: string): string {
  return path.join(projectRoot, '.openbuff', 'trusted-bundles')
}

export function trustedBundleFile(storeDir: string, sha256: string): string {
  if (!SHA256.test(sha256))
    throw new TrustedBundleError('bundle_ref_invalid', 'sha256 is malformed')
  return path.join(storeDir, `${sha256}.mjs`)
}

export function bundleSha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

type Loaded = Record<string, unknown>
const loaded = new Map<string, Loaded>()
// Only absolute bundle paths are ever loaded, so the anchor is irrelevant.
// `import.meta.url` is undefined once this file is bundled to CommonJS.
const requireModule = createRequire(path.join(process.cwd(), 'trusted-bundle.cjs'))

/**
 * Verify the stored bytes against the reference, load the module and return the
 * generator behind `<exportName>.handleSteps`. Throws a typed error for every
 * way this can fail; there is deliberately no fallback to source text, which
 * would run the same agent with its imports missing.
 */
export function resolveTrustedBundleHandleSteps(
  ref: unknown,
  storeDir: string,
): (...args: never[]) => unknown {
  if (!isTrustedBundleRef(ref))
    throw new TrustedBundleError(
      'bundle_ref_invalid',
      'expected exactly { sha256, exportName }',
    )
  const file = trustedBundleFile(storeDir, ref.sha256)
  let bytes: Buffer
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile())
      throw new TrustedBundleError('bundle_missing', 'the stored bundle is not a file')
    if (stat.size > MAX_TRUSTED_BUNDLE_BYTES)
      throw new TrustedBundleError('bundle_too_large', `${stat.size} bytes`)
    bytes = fs.readFileSync(file)
  } catch (error) {
    if (error instanceof TrustedBundleError) throw error
    throw new TrustedBundleError(
      'bundle_missing',
      `no bundle ${ref.sha256} in the configured store`,
    )
  }
  const actual = bundleSha256(bytes)
  if (actual !== ref.sha256)
    throw new TrustedBundleError(
      'bundle_hash_mismatch',
      `stored bytes hash to ${actual}, the template declares ${ref.sha256}`,
    )
  let mod = loaded.get(file)
  if (!mod) {
    try {
      mod = requireModule(file) as Loaded
    } catch (error) {
      throw new TrustedBundleError(
        'bundle_load_failed',
        error instanceof Error ? error.message : String(error),
      )
    }
    loaded.set(file, mod)
  }
  const definition = mod[ref.exportName]
  const steps =
    typeof definition === 'object' && definition !== null
      ? (definition as { handleSteps?: unknown }).handleSteps
      : undefined
  if (!isGeneratorFunction(steps))
    throw new TrustedBundleError(
      'bundle_export_invalid',
      `export ${ref.exportName} has no generator handleSteps`,
    )
  return steps
}
