// Find tree-sitter.wasm so the SDK's tree-sitter parser singleton can load
// it at runtime. Must be the very first import in `index.tsx`: subsequent
// imports (the SDK / code-map) eagerly construct the parser, and its init
// reads what we publish here on `globalThis` and via the env var.
//
// Final approach after several attempts to embed the wasm into the bun
// --compile binary all failed on Windows (the bytes ended up in the
// binary, but every JS-level retrieval mechanism — `with { type: 'file' }`
// import binding, base64 string literals, chunked base64 in a generated
// module, function-export wrappers — was either tree-shaken, transformed
// by the minifier, or otherwise stripped):
//
//   ship tree-sitter.wasm as a sibling file next to the binary.
//
// It's 200KB, the npm tarball already contains the binary; adding one
// more file is trivial. The build script copies the wasm into `cli/bin/`
// after compile, and the release workflow tarballs both so the downloader
// extracts both into the same directory. At runtime, `process.execPath`
// plus a relative file lookup gets us the wasm with zero bundler involvement.

import { existsSync, readFileSync } from 'fs'
import { dirname, isAbsolute, join, resolve } from 'path'

// Where to look for the sibling tree-sitter.wasm. We can't just use
// `dirname(process.execPath)`: at pre-init time inside a bun --compile
// binary on Windows, `process.execPath` returns the *bunfs* internal
// path (`B:\~BUN\root\<binary>.exe`) rather than the on-disk path of
// the .exe the user invoked. By the time main() runs it switches to
// the disk path, but pre-init has long since bailed out.
//
// Try several sources in order; the first whose sibling .wasm exists
// wins. argv[0] is normally the path the binary was invoked with —
// always a real disk path, never bunfs. execPath is kept as a fallback
// for environments where argv[0] is something exotic.
const candidates = (
  [process.argv[0], process.execPath] as Array<string | undefined>
)
  .filter((p): p is string => typeof p === 'string' && p.length > 0)
  .map((p) => (isAbsolute(p) ? p : resolve(p)))
  .map((p) => join(dirname(p), 'tree-sitter.wasm'))

// A manifested release owns its asset set even if the parser runtime is
// missing. The legacy layout, which has no manifest, is anchored by the WASM.
const packagedPath = candidates.find((p) =>
  existsSync(join(dirname(p), 'tree-sitter-manifest.json')),
)
const siblingPath = packagedPath ?? candidates.find((p) => existsSync(p))
const hasSiblingWasm = !!siblingPath && (!packagedPath || existsSync(siblingPath))

// Pre-init diagnostic — only fires when --smoke-tree-sitter is set so we
// don't spam every run. We need to see what argv[0] / execPath looked
// like at this exact phase on Windows: the round-7 main() diag showed
// disk paths, but pre-init silently bailed, meaning module-init time
// gives different values. argv[0] alone wasn't enough to fix it.
if (process.argv.includes('--smoke-tree-sitter')) {
  console.error(
    `[pre-init diag] argv[0]=${process.argv[0]}\n` +
      `[pre-init diag] execPath=${process.execPath}\n` +
      `[pre-init diag] candidates=${JSON.stringify(candidates)}\n` +
      `[pre-init diag] resolved siblingPath=${siblingPath ?? '<none>'}\n`,
  )
}

if (siblingPath) {
  // Tell init-node.ts (in code-map / the SDK bundle) where the wasm
  // is. The locateFile callback there will hand this path to
  // emscripten, which fs.readFile's it.
  process.env.CODEBUFF_TREE_SITTER_WASM_PATH = siblingPath
  const override = process.env.CODEBUFF_WASM_DIR
  if (!override || !isAbsolute(override) || override.includes('..')) {
    process.env.CODEBUFF_WASM_DIR = dirname(siblingPath)
  }

  // Also publish on globalThis for the parser resolver and smoke command.
  const assets = globalThis as {
    __CODEBUFF_TREE_SITTER_WASM_PATH__?: string
    __OPENBUFF_PACKAGED_CLI_ASSET_DIR__?: string
  }
  assets.__CODEBUFF_TREE_SITTER_WASM_PATH__ = siblingPath
  if (packagedPath) assets.__OPENBUFF_PACKAGED_CLI_ASSET_DIR__ = dirname(packagedPath)
}

/**
 * Read + publish the sibling tree-sitter.wasm bytes.
 *
 * Memoized so the bytes are read at most once per process; the bytes are
 * handed straight to Parser.init({ wasmBinary }) so the SDK doesn't need to
 * round-trip through emscripten's path resolution. The path env/global
 * published above remains available as a fallback channel either way.
 *
 * Compatibility: this is invoked at module-import time below. code-map's
 * init-node.ts reads __CODEBUFF_TREE_SITTER_WASM_BINARY__ at its own
 * Parser.init, and publishing the bytes only on the --smoke-tree-sitter
 * diagnostic path would force the normal startup/highlight path back onto
 * the path-resolution fallback that is unreliable for Windows bun --compile
 * binaries (bunfs paths ENOENT under fs.existsSync). The single ~200KB
 * readFileSync is cheap relative to the rest of startup.
 */
export function publishWasmBinary(): Uint8Array | null {
  const globalWithBinary = globalThis as {
    __CODEBUFF_TREE_SITTER_WASM_BINARY__?: Uint8Array
  }
  const cached = globalWithBinary.__CODEBUFF_TREE_SITTER_WASM_BINARY__
  if (cached && cached.byteLength > 0) {
    return cached
  }
  if (!hasSiblingWasm || !siblingPath) {
    return null
  }
  try {
    const buf = readFileSync(siblingPath)
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    globalWithBinary.__CODEBUFF_TREE_SITTER_WASM_BINARY__ = bytes
    return bytes
  } catch (err) {
    console.error(
      '[tree-sitter pre-init] readFileSync failed for sibling wasm at',
      siblingPath,
      '—',
      err instanceof Error ? err.message : String(err),
    )
    return null
  }
}

// `--smoke-tree-sitter` is the deterministic CI gate. The handler lives at
// the top of main() in cli/src/index.tsx (before parseArgs).

// Publish the sibling wasm bytes eagerly on the NORMAL startup/highlight
// path too — not just the --smoke-tree-sitter diagnostic gate — so
// code-map's init-node.ts finds __CODEBUFF_TREE_SITTER_WASM_BINARY__
// already published when its Parser.init runs (see the compatibility note
// on publishWasmBinary). Memoized: the smoke path's later call is a no-op.
publishWasmBinary()
