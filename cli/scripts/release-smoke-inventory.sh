#!/usr/bin/env bash
set -euo pipefail
archive=$1
target=$2
mode=$3
case $mode in
  full) limitations=none ;;
  probe-only) limitations='full TUI unavailable on legacy Intel macOS' ;;
  emulated) limitations='emulated version, help and code-map only; no native or TUI pass inferred' ;;
  *) printf 'Unknown release smoke mode: %s\n' "$mode" >&2; exit 2 ;;
esac

version=$(bun --version)
printf 'target=%s\nmode=%s\nlimitations=%s\nrunner=%s\narch=%s\nbun=%s\n' \
  "$target" "$mode" "$limitations" "${RUNNER_OS:-$(uname -s)}" \
  "${RUNNER_ARCH:-$(uname -m)}" "$version"
if command -v sha256sum >/dev/null; then
  sha256sum "$archive"
else
  shasum -a 256 "$archive"
fi
tar -tvzf "$archive"