#!/usr/bin/env bash
# Print the release tarball entries, one per line, relative to the bin dir.
# Shared by every "Create tarball" step in .github/workflows/cli-release-build.yml
# so the release list and local verification use the same code.
#
# Usage: release-tarball-files.sh <bin-dir> <binary-file> <target> <expected-backend> [--legacy-macos]
#
# Entries: the binary, every tree-sitter*.wasm, tree-sitter-manifest.json,
# every tree-sitter-queries/*.scm (N09: without them the index has no symbols,
# calls or imports), the validated repository-intelligence manifest and native
# sidecar when selected, plus libopentui.dylib and rg on the legacy macOS lane.
# Fails closed on missing, mismatched, unsupported or corrupt intelligence assets.
set -euo pipefail

BIN_DIR="${1:?bin dir required}"
BINARY_FILE="${2:?binary file required}"
TARGET="${3:?release target required}"
EXPECTED_BACKEND="${4:?expected intelligence backend required}"
LEGACY_MACOS="${5:-}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

cd "$BIN_DIR"

fail() {
  echo "release-tarball-files: $*" >&2
  exit 1
}

[[ -f "$BINARY_FILE" ]] || fail "missing binary $BINARY_FILE"
echo "$BINARY_FILE"

shopt -s nullglob
wasm=(tree-sitter*.wasm)
((${#wasm[@]} > 0)) || fail "no tree-sitter*.wasm in $BIN_DIR"
printf '%s\n' "${wasm[@]}"

[[ -f tree-sitter-manifest.json ]] || fail "missing tree-sitter-manifest.json"
echo tree-sitter-manifest.json

queries=(tree-sitter-queries/*.scm)
((${#queries[@]} > 0)) || fail "no tree-sitter-queries/*.scm in $BIN_DIR"
printf '%s\n' "${queries[@]}"

backend="$(bun "$SCRIPT_DIR/repository-intelligence-package.ts" "$PWD" "$TARGET" "$EXPECTED_BACKEND")" || fail "repository intelligence package validation failed"
echo repository-intelligence-manifest.json
if [[ "$backend" == "rust-sqlite" ]]; then
  if [[ "$TARGET" == win32-* ]]; then
    echo openbuff-intelligence.exe
  else
    echo openbuff-intelligence
  fi
fi

if [[ "$LEGACY_MACOS" == "--legacy-macos" ]]; then
  for extra in libopentui.dylib rg; do
    [[ -f "$extra" ]] || fail "missing $extra"
    echo "$extra"
  done
fi
