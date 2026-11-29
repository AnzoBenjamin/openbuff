# Provider/model reliability — offline verification

Scope: current working tree based on `23f4334b7`, including in-progress provider/API changes. These are local fixture/transport observations, not provider certification or a whole-repo audit. No product files, real credentials or external inference were used.

## Reproduced gaps

| Control | Observed behavior | Source boundary |
| --- | --- | --- |
| Explicit active config plus project-local config, then add a provider through `writeProviderConfigFile({ cwd, config })` | Wrote only `project/openbuff.json`; the explicitly selected config remained effective with only its original provider. | `sdk/src/provider-config.ts:3571`, `:3867`; explicit read selection in `sdk/src/provider-config.ts`. |
| Same add operation on an existing plain project config with `approvalMode: strict` and `sandbox.mode: project` | Both fields disappeared from the project file. The fixture used an explicit active file, so this demonstrates the write loss, not a live downgrade. Without the override, the project file can be effective. | `sdk/src/provider-config.ts:3894`; additive merge reconstructs a hand-picked subset of schema fields. |
| Streaming, configured same-model backup, primary returns `429 insufficient_quota` and `Retry-After: 300` | Both sends targeted the primary; after one injected `120000` ms sleep the backup still was not tried. | `sdk/src/impl/failover.ts:88`; `sdk/src/retry-config.ts:518`. |
| Streaming, configured same-model backup, primary emits transient `ECONNREFUSED` | Two primary attempts and one injected 1000 ms delay, no backup attempt. | SDK retry classification accepts transient transport errors; failover classifier requires one of its HTTP statuses or the empty-stream marker. |
| Streaming, primary returns `503`, first backup has missing credential, second backup registered | Only the primary sent HTTP; missing key stopped the chain before the last backup. With the primary credential missing, no configured backup was contacted. | `sdk/src/impl/llm.ts:1517`; failover explicitly rejects `provider_configuration`. |
| Text generation and structured generation, same-model backup, failing primary `503` | Each sent two requests to the primary and no backup. | `sdk/src/impl/llm.ts:2544`, `:2747`; resolves before entering the single-model retry helper. |

## Existing tests and controls

- SDK source focused adapter/resilience/failover/model-override group: 110 pass in 7 files.
- SDK source focused provider-config/host-config/local-endpoint/project-trust group: 81 pass in 5 files.
- CLI picker/recovery/provider diagnostic group using the installed OpenTUI test preload: 34 pass in 5 files. Paths importing `@openbuff/sdk` can resolve an existing dist artifact; this is not a release-build claim.
- `test/fixtures/body/provider-retry.ts`: 44 offline scripted HTTP/SSE controls passed with a scrubbed environment and temporary home, `refusedFetches: 0`.

## Coverage and exclusions

| Surface | Evidence |
| --- | --- |
| `cli/`: onboarding, setup, diagnostics, model picker, headless/attached readiness | `setup-ux.md`, `route-consumers.md`, targeted CLI tests |
| `sdk/`: config, credential/trust, resolver, adapters, retry, request admission, serve/ACP | `config-creds.md`, `protocol-impl.md`, `retry-policy.md`, `route-consumers.md`, offline probes |
| `common/`, `packages/agent-runtime/`, `packages/internal/`, `agents/`: request/event contracts, runtime retry and supervision, provider adapters, shipped route consumers | `protocol-impl.md`, `retry-policy.md`, `route-consumers.md`; only provider-related code |
| `docs/`, `openbuff.d.example/`: provider contract and examples; `.github/`, `scripts/`, `test/`, `evals/`: validation/inventory entry points | Config/examples and project validation commands inspected; no general docs, CI, or eval audit |
| `.agents/`, `.bin/`, `.vscode/`, `agents-graveyard/`, `rust/` and the other `packages/` internals (build tools, code-map, indexer storage) | Out of scope: local harness/session artifacts, wrappers, IDE metadata, archived agents, native tooling, and indexing/build internals; embedding routing is covered only at the provider boundary |

Untracked development state, dependency/build artifacts, and real credentials were not audited. No live-provider behavior, cost, or release build was tested.
