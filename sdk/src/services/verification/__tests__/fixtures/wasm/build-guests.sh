#!/bin/sh
# Rebuild the checked-in real Rust guests without Cargo or network access.
# Pass one explicitly selected 1.100+ rustc with wasm32-unknown-unknown std.
set -eu

if [ "$#" -ne 1 ]; then
  printf '%s\n' 'usage: build-guests.sh /path/to/selected/rustc' >&2
  exit 2
fi

fixtures=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
rustc=$1
mkdir -p "$fixtures/modules"
for source in "$fixtures"/guests/*.rs; do
  name=${source##*/}
  name=${name%.rs}
  "$rustc" --target=wasm32-unknown-unknown --edition=2021 --crate-type=bin \
    -C panic=abort -C opt-level=z -C codegen-units=1 -C debuginfo=0 -C strip=symbols \
    "$source" -o "$fixtures/modules/$name.wasm"
done

printf 'openbuff\x00\x01\xff' > "$fixtures/input.bin"
: > "$fixtures/SHA256SUMS"
for artifact in "$fixtures"/modules/*.wasm "$fixtures/input.bin"; do
  digest=$(sha256sum "$artifact")
  printf '%s  %s\n' "${digest%% *}" "${artifact#"$fixtures"/}" >> "$fixtures/SHA256SUMS"
done
