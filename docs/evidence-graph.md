# Evidence graph and claim decisions (TV-21)

The canonical contracts live in `common/src/types/evidence-graph.ts`. Graph construction, integrity checks, the pure claim reducer, and causal traversal live under `common/src/util/`. The SDK, Base2, and CLI use that common reducer; they must not independently promote claims by exit status, parsing success, filenames, or model assertions.

## Immutable identities and provenance

Records carry immutable IDs for subject, exact basis, plan, node, attempt, artifact, property, claim, witness, comparison, decision, and live receipt. IDs use a schema-versioned SHA-256 payload identity. Ordered events carry causal parents, and graph validation rejects missing references, inconsistent entity kinds, and derivation cycles.

Typed links cover generated-from, actually-consumed, evaluated-on, supports, contradicts, reduced-from, replayed-as, selected-over, applied-as, validated-by, and invalidated-by. Contradictory results remain present rather than being overwritten.

A claim has an exact scope, required coverage unit, expected and observed inputs, exclusions, required obligations, and a permitted purpose. Its executed status, property verdict, evidence kind, and authority are independent facts. The exact project/configuration/dependency/tool/environment identities are linked through its basis and attempts.

## Authority boundary

Only a host-owned authority may issue or verify a live receipt. `createEvidenceAuthority` requires explicit 32-byte key material; it never reads provider credentials or an ambient API key. A receipt binds the claim, graph evidence head, issuer, purpose, issue/expiry time, and canonical HMAC signature. The secret is not serialized into graphs, decisions, or projections.

`evaluateEvidenceDecision` takes an optional trusted verifier. Verification and comparison fail closed without a valid receipt and host verification. Inspection may retain unsigned observations, but model-assertions, imported observations, previews, and reconstructions never mint native-run credit.

The signature field is evidence of the host's observation and scope, **not** approval to execute a process, mutate a checkout, or apply a patch. An adapter or tool result cannot authorize its own receipt by supplying a flag or echoing a digest.

## Kind-specific admissibility

- **Compiler/static analysis:** named inputs, configuration, and analysis coverage are required. Empty findings can support absence only with confirmed coverage.
- **Runtime/examples/property generation/fuzzing:** executed, skipped, discarded, and failing cases are distinct. Zero executed cases never pass a required suite. Generated checks require a recorded seed; explicit, scoped exclusions remain visible.
- **Kernel proofs/discharged verification conditions:** audited kernel identity and axioms are distinct from solver assumptions. Required obligations must be discharged. A cited discharge must itself be signed, current, complete, and semantically match that obligation.
- **Bounded search:** finite bounds and complete exploration are required for absence. A counterexample needs its named witness. Sampling, interruption, or partial exploration is inconclusive, not exhaustive proof.
- **Compatibility:** the direction, artifact/version, target, and consumer corpus must be proven. Compatibility also requires an `actually-consumed` link from a consumer attempt; an artifact reference or matching filename alone is not use.
- **Measurement:** metric, unit, estimate, uncertainty, workload/environment, repeated samples, and output equivalence are required. A comparison must have a usable counterparty, not an empty set or mismatched property scope.
- **Observation/preview/reconstruction:** these retain a captured event, proposed effect, or derived explanation with gaps. They may be inspected, not promoted into verification.

A successful detector can produce a failed property while its execution itself completed successfully. Admissibility describes what the evidence supports for the requested purpose, not whether the code under test is defect-free or whether the process exited zero.

Incomplete schedules, failed producers, revoked or expired evidence, foreign authority, changed snapshots, unresolved obligations, and contradictory evidence do not become passing results. A same-input decision may be reused after the same checks are performed again; an expired or altered graph must not ride on an old receipt.

## SDK, Base2, JSON, and CLI

`createToolchainVerificationService` accepts an optional `evidenceAuthority` verifier. `evaluateClaims` returns the common decision; `projectClaims` and `evidenceJson` expose the canonical result and causal evidence trail. `createEvidenceDecisionService` is also available independently for host use.

Base2's `agents/base2/evidence-projection.ts` exposes the same decision for its host. It does not change the existing gate, child ownership, repair cadence, or application permissions.

The CLI's structured-result view recognizes the SDK decision wire envelope and revalidates its graph. The host must supply the verifier separately as `StructuredResult({ value, authority })`; it cannot be supplied in model/tool JSON. Without host verification, a claimed verified result is rendered ineligible rather than trusted.

## Causal traces and artifact contents

`readEvidenceTrail` follows causal parents and typed witnesses/authority references back through attempts and plans to the exact subject and basis. Its record IDs, records, and links permit a client to trace a decision and return along those links. Contradictory and invalidated records remain inspectable.

The common trace is not an unscoped artifact reader or log transport. Raw tool output and actual artifact bytes remain behind host-authorized evidence/storage access and scoped lazy reads. SHA-256 references, byte lengths, tool identities, and receipt provenance link those reads to the decision without revealing host keys or ambient provider credentials.

## Validation scope

The focused reducer matrix exercises all supported evidence kinds and negative controls. SDK integration exercises host authority, JSON serialization, full causal traversal, inactive comparison peers, and replay. CLI render tests exercise both host-verified display and refusal without authority. These foundations do not claim that every native confinement backend, remote verification service, or subsequent execution/persistence increment is qualified.
