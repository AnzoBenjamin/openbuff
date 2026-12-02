#!/usr/bin/env bash
set -euo pipefail
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
bun=$(realpath -- "$(command -v bun)")
mounts=(--ro-bind /usr /usr --ro-bind "$bun" /tools/bun)
for path in /bin /lib /lib64 /etc/passwd /etc/group; do
  if [[ -e $path ]]; then mounts+=(--ro-bind "$path" "$path"); fi
done

# A fresh root avoids host profile reads and gives the local relay a private
# socket path with the correct ownership. Only repository paths are shared.
exec bwrap --unshare-user --unshare-net --unshare-pid --die-with-parent --new-session --clearenv \
  --tmpfs / --proc /proc --dev /dev --dir /tmp --chmod 0700 /tmp \
  "${mounts[@]}" --bind "$repo" "$repo" --chdir "$repo" \
  --setenv PATH /tools:/usr/bin:/bin \
  /tools/bun --no-env-file --no-install scripts/measure-cli-baseline.ts "$@"