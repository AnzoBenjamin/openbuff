import * as path from 'path'
import { fileURLToPath } from 'node:url'

declare const __dirname: string | undefined
// The SDK builder binds this to the emitted entry at runtime. Bun can inline
// an imported module's __dirname as an absolute checkout path in CJS output.
declare const __OPENBUFF_SDK_BUNDLE_DIR__: (() => string) | undefined

export function getBundledSdkAssetDir(): string | undefined {
  // The standalone CLI owns its sibling assets, not the SDK's npm layout.
  if (process.env.CODEBUFF_IS_BINARY === 'true') return undefined
  return typeof __OPENBUFF_SDK_BUNDLE_DIR__ === 'function'
    ? __OPENBUFF_SDK_BUNDLE_DIR__()
    : undefined
}

export function getPackagedCliAssetDir(): string | undefined {
  if (process.env.CODEBUFF_IS_BINARY !== 'true') return undefined
  // The CLI pre-init selects this beside the executable, even when a
  // manifested installation is missing tree-sitter.wasm.
  return (globalThis as { __OPENBUFF_PACKAGED_CLI_ASSET_DIR__?: string })
    .__OPENBUFF_PACKAGED_CLI_ASSET_DIR__
}

/**
 * Return the directory of this module, used to resolve on-disk assets
 * (tree-sitter `.scm` queries and `.wasm` grammars) relative to the package
 * instead of the process cwd.
 *
 * The caller supplies its static `import.meta.url` for ESM. In CJS bundles,
 * the lexical `__dirname` is used directly; no dynamically-compiled function
 * or process cwd is needed.
 *
 * If no module URL is supplied, the legacy `require.resolve` fallback tries
 * the source package entry. It may be unavailable to strict ESM consumers, in
 * which case callers retain their existing cwd fallback and fail-open behavior.
 */
export function getDirnameDynamically(moduleUrl?: string): string | undefined {
  if (moduleUrl) {
    try {
      return path.dirname(fileURLToPath(moduleUrl))
    } catch {
      // Continue through the legacy runtime probes below.
    }
  }

  if (typeof __dirname === 'string') return __dirname
  // Legacy fallback for callers that do not supply a module URL.
  try {
    return path.dirname(require.resolve('@codebuff/code-map'))
  } catch {
    return undefined
  }
}
