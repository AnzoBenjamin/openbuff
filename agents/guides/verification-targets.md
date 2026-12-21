# Verification target discovery and execution

Read `docs/verification-target-support.md` before choosing a verification target. The file is generated from `common/src/util/verification-targets.ts`; update that registry and regenerate it instead of maintaining a second language list.

## Decision rules

- Target declarations are not execution evidence. A configured command, index hit, parser, or language-server entry does not authorize execution or prove a result.
- Resolve namespace/dialect, owning root, manifest, tool/version range, target, and operation before freezing a recipe. Multiple plausible owners require an explicit selection.
- Preserve legacy `editor.*` language IDs when present. Do not invent LSP support for schema, hardware, proof, scene, or binary-only targets.
- Validate graph bindings, cycles, duplicate outputs, aliases, and fan-out before execution. Do not silently rebuild, search for a same-name substitute, or treat a declared dependency as actual use.
- Use host-owned artifacts and receipts. Consumers must read the expected content digest. Missing reads, changed bytes, malformed input, missing prerequisites, or failed producers block only dependent claims and preserve independent results.
- Never install tools or load repository code as an adapter implied by discovery. Tool paths, adapters, approvals, and execution capabilities are separately supplied by the host.

See `docs/testing.md#verification-plan-tv-01-conformance` for focused and native-fixture commands and their toolchain limitations.
