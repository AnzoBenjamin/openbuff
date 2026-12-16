#!/usr/bin/env bash
set -euo pipefail
archive=${1:?release archive required}
target=${2:?release target required}
mode=${3:?smoke mode required}
expected_backend=${4:?expected repository intelligence backend required}
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

case $mode in
  full) limitations=none ;;
  probe-only) limitations='full TUI unavailable on the legacy macOS toolchain' ;;
  emulated) limitations='emulated target; package smoke only, no native-host or TUI pass inferred' ;;
  *) printf 'Unknown release smoke mode: %s\n' "$mode" >&2; exit 2 ;;
esac

normalized_target=${target%-legacy}
if [[ "$mode" == emulated ]]; then
  [[ "$normalized_target" == linux-arm64 ]] || {
    printf 'Emulated smoke is only configured for linux-arm64, not %s\n' "$target" >&2
    exit 1
  }
else
  runner="$(bun -e 'process.stdout.write(`${process.platform}-${process.arch}`)')"
  [[ "$runner" == "$normalized_target" ]] || {
    printf 'Release target %s is not running on its native host (%s)\n' "$normalized_target" "$runner" >&2
    exit 1
  }
fi

entries=$(tar -tzf "$archive")
[[ -n "$entries" ]] || { printf 'Release archive is empty\n' >&2; exit 1; }
while IFS= read -r entry; do
  [[ -n "$entry" ]] || continue
  case "$entry" in
    /*|../*|*/../*|*/..|..) printf 'Unsafe release archive entry: %s\n' "$entry" >&2; exit 1 ;;
  esac
done <<< "$entries"
[[ "$(printf '%s\n' "$entries" | sort | uniq -d)" == '' ]] || {
  printf 'Release archive contains duplicate paths\n' >&2
  exit 1
}
grep -Fxq repository-intelligence-manifest.json <<< "$entries" || {
  printf 'Release archive is missing repository-intelligence-manifest.json\n' >&2
  exit 1
}

inspection="$(mktemp -d)"
trap 'rm -rf "$inspection"' EXIT
tar -xzf "$archive" -C "$inspection"
backend="$(bun "$script_dir/repository-intelligence-package.ts" "$inspection" "$target" "$expected_backend")"

version=$(bun --version)
printf 'target=%s\nmode=%s\nlimitations=%s\nrepository_intelligence_backend=%s\nrunner=%s\narch=%s\nbun=%s\n' \
  "$target" "$mode" "$limitations" "$backend" "${RUNNER_OS:-$(uname -s)}" \
  "${RUNNER_ARCH:-$(uname -m)}" "$version"
if command -v sha256sum >/dev/null; then
  sha256sum "$archive"
else
  shasum -a 256 "$archive"
fi
tar -tvzf "$archive"
