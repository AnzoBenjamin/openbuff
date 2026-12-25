#!/usr/bin/env bash
# Run shipped definitions against source or an exact extracted SDK candidate.
set -euo pipefail
[[ $(uname -s) == Linux ]] || { echo 'Offline lifecycle requires Linux namespaces.' >&2; exit 2; }
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
bun=$(realpath -- "$(command -v bun)")
net=$(readlink /proc/self/ns/net)
mounts=(--ro-bind /usr /usr --ro-bind "$repo" "$repo" --ro-bind "$bun" /tools/bun)
for dir in /lib /lib64 /bin /sbin; do
  if [[ -L $dir ]]; then mounts+=(--symlink "$(readlink "$dir")" "$dir")
  elif [[ -d $dir ]]; then mounts+=(--ro-bind "$dir" "$dir"); fi
done
entry='' cell=source cargo=0
if [[ ${1:-} == '--cargo' ]]; then
  cargo=1; shift
  # CI puts the pinned sysroot on PATH ahead of rustup's HOME-dependent
  # proxies. Expose only the read-only compiler and its runtime, never HOME.
  compiler=$(realpath -e -- "$(command -v rustc)")
  if [[ $compiler == */bin/rustc && $compiler != /usr/bin/rustc ]]; then
    sysroot=${compiler%/bin/rustc}
    [[ -n $sysroot && -d $sysroot/lib/rustlib ]] || { echo 'Invalid Rust sysroot' >&2; exit 2; }
    mounts+=(--ro-bind "$sysroot/bin" /rust/bin --ro-bind "$sysroot/lib" /rust/lib)
    for tool in cargo cargo-clippy cargo-fmt clippy-driver rustc rustdoc rustfmt; do
      [[ -x $sysroot/bin/$tool ]] || { echo "Missing Rust component: $tool" >&2; exit 2; }
      mounts+=(--symlink "/rust/bin/$tool" "/tools/$tool")
    done
  fi
fi
if [[ $# == 2 && $1 == '--packed-consumer' ]]; then
  consumer=$(realpath -e -- "$2")
  entry="$consumer/node_modules/@openbuff/sdk/dist/index.mjs"
  [[ $consumer != / && $consumer != "$repo" && -f $entry && ! -L $entry ]] || { echo 'Missing extracted SDK candidate.' >&2; exit 2; }
  mounts+=(--ro-bind "$consumer" "$consumer")
  cell=packed-esm
elif [[ $# != 0 ]]; then
  echo 'Usage: bash scripts/run-offline-base2.sh [--cargo] [--packed-consumer <dir>]' >&2
  exit 2
fi
sha=$(sha256sum "$repo/cli/src/agents/bundled-agents.generated.ts")
sdk=''
if [[ -n $entry ]]; then sdk=$(sha256sum "$entry"); fi
bwrap --unshare-user --unshare-net --unshare-pid --die-with-parent --new-session --clearenv \
  --tmpfs / --proc /proc --dev /dev --dir /tmp --chmod 0700 /tmp --dir /tmp/profile \
  "${mounts[@]}" --chdir "$repo" \
  --setenv PATH /tools:/usr/bin:/bin --setenv HOME /tmp/profile --setenv TMPDIR /tmp \
  --setenv OPENBUFF_CONFIG_DIR /tmp/profile --setenv OPENBUFF_TELEMETRY 0 --setenv DO_NOT_TRACK 1 \
  --setenv OPENBUFF_PACKED_LIFECYCLE_ENTRY "$entry" \
  --setenv OPENBUFF_TEST_SHIPPED_CARGO "$cargo" \
  /bin/bash -euo pipefail -c '
    [[ $(readlink /proc/self/ns/net) != "$1" ]] || { echo "Network namespace was not isolated" >&2; exit 2; }
    [[ $(ip -o link show | wc -l) == 1 ]] && ip -o link show lo | grep -Eq "<[^>]*LOOPBACK[^>]*UP" || {
      echo "Network namespace does not have exactly one active interface (lo)" >&2; exit 2;
    }
    suites=(./sdk/src/__tests__/shipped-base2-contract.test.ts)
    required_cases=21
    if [[ $OPENBUFF_TEST_SHIPPED_CARGO == 1 ]]; then
      command -v cargo cargo-clippy cargo-fmt rustfmt rustc clippy-driver >/dev/null || { echo "Cargo/clippy lifecycle prerequisites unavailable" >&2; exit 2; }
      rustc --version; cargo --version; cargo clippy --version; cargo fmt --version
      suites+=(./sdk/src/__tests__/shipped-cargo-repair.integration.test.ts)
      required_cases=24
    fi
    bun --no-env-file --no-install test --isolate "${suites[@]}" 2>&1 | tee /tmp/lifecycle-test.log
    passed= pass_summaries=0 invalid_counts=0
    while IFS= read -r line || [[ -n $line ]]; do
      if [[ $line =~ ^[[:space:]]*([0-9]+)[[:space:]]+(pass|skip|todo|fail)[[:space:]]*$ ]]; then
        count=${BASH_REMATCH[1]}
        kind=${BASH_REMATCH[2]}
        case $kind in
          pass) pass_summaries=$((pass_summaries + 1)); passed=$count ;;
          skip|todo|fail) [[ $count =~ [1-9] ]] && invalid_counts=1 ;;
        esac
      fi
    done < /tmp/lifecycle-test.log
    [[ $pass_summaries -eq 1 && $passed == "$required_cases" && $invalid_counts -eq 0 ]] || {
      echo "Lifecycle did not execute all $required_cases required cases without skips (pass count: ${passed:-missing})" >&2; exit 1;
    }
  ' openbuff-lifecycle "$net"
printf 'P74_LIFECYCLE scope=%s platform=%s agent_bundle_sha256=%s sdk_entry_sha256=%s network=isolated-loopback cargo=%s\n' \
  "$cell" "$(uname -m)" "${sha%% *}" "${sdk%% *}" "$cargo"
