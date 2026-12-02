import fs from 'node:fs'
import path from 'node:path'

import {
  MAX_TRUSTED_BUNDLE_BYTES,
  TrustedBundleError,
  bundleSha256,
  isTrustedBundleRef,
  trustedBundleFile,
} from '@codebuff/common/templates/trusted-bundle'

import type { TrustedBundleRef } from '@codebuff/common/templates/trusted-bundle'

export type TrustedBundleBuild = {
  ref: TrustedBundleRef
  /** Absolute path of the stored bundle inside the store directory. */
  file: string
  byteLength: number
  /** Source files the build read, relative to the entrypoint's directory. */
  inputs: string[]
}

type BunBuildApi = {
  build(options: { entrypoints: string[] } & Record<string, unknown>): Promise<{
    success: boolean
    logs?: Array<{ message?: string }>
    outputs: Array<{ arrayBuffer(): Promise<ArrayBuffer> }>
    metafile?: { inputs?: Record<string, unknown> }
  }>
}

/**
 * Build a trusted agent entrypoint and everything it imports into one ES
 * module and store it under the sha256 of its exact bytes.
 *
 * The result is a reference, not a path: `{ sha256, exportName }`. A consumer
 * that holds the same store re-hashes the bytes before it loads them. Building
 * is deterministic for identical sources, so an unchanged agent yields the same
 * reference and an edit to the entrypoint or to any imported file yields a new
 * one.
 *
 * This fixes code. It does not fix mutable module state, host I/O or
 * nondeterminism inside the generator, and it makes no claim about them.
 */
export async function buildTrustedBundle(options: {
  entrypoint: string
  storeDir: string
  /** Export of the bundle that is the agent definition. Defaults to `default`. */
  exportName?: string
}): Promise<TrustedBundleBuild> {
  const bun = (globalThis as unknown as { Bun?: BunBuildApi }).Bun
  if (!bun || typeof bun.build !== 'function')
    throw new TrustedBundleError(
      'bundle_load_failed',
      'building a trusted bundle requires the Bun runtime',
    )
  const entrypoint = path.resolve(options.entrypoint)
  const exportName = options.exportName ?? 'default'
  if (!isTrustedBundleRef({ sha256: '0'.repeat(64), exportName }))
    throw new TrustedBundleError(
      'bundle_ref_invalid',
      `export name ${JSON.stringify(exportName)} is not a valid identifier`,
    )

  let result: Awaited<ReturnType<BunBuildApi['build']>>
  try {
    result = await bun.build({
      entrypoints: [entrypoint],
      target: 'bun',
      format: 'esm',
      splitting: false,
      sourcemap: 'none',
      minify: false,
      packages: 'bundle',
      metafile: true,
    })
  } catch (error) {
    // Bun reports unresolved imports and syntax errors by throwing.
    const nested = (error as { errors?: unknown[] } | null)?.errors
    const messages = (Array.isArray(nested) && nested.length > 0
      ? nested
      : [error]
    ).map((item) =>
      item instanceof Error
        ? item.message
        : String((item as { message?: unknown } | null)?.message ?? item),
    )
    throw new TrustedBundleError('bundle_load_failed', messages.join('; '))
  }
  if (!result.success || result.outputs.length !== 1)
    throw new TrustedBundleError(
      'bundle_load_failed',
      result.success
        ? `expected one bundled output, got ${result.outputs.length}`
        : (result.logs ?? []).map((log) => log.message ?? '').join('; ') ||
            'bundling failed',
    )
  const bytes = new Uint8Array(await result.outputs[0]!.arrayBuffer())
  if (bytes.byteLength > MAX_TRUSTED_BUNDLE_BYTES)
    throw new TrustedBundleError(
      'bundle_too_large',
      `${bytes.byteLength} bytes`,
    )

  const sha256 = bundleSha256(bytes)
  const file = trustedBundleFile(path.resolve(options.storeDir), sha256)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  // Content-addressed: an existing file with this name already has these bytes
  // unless the store was tampered with, which the consumer's re-hash catches.
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(temporary, bytes, { mode: 0o600 })
    fs.renameSync(temporary, file)
  } finally {
    fs.rmSync(temporary, { force: true })
  }

  const base = path.dirname(entrypoint)
  return {
    ref: { sha256, exportName },
    file,
    byteLength: bytes.byteLength,
    inputs: Object.keys(result.metafile?.inputs ?? {})
      .map((input) =>
        path.relative(base, path.resolve(base, input)).split(path.sep).join('/'),
      )
      .sort(),
  }
}
