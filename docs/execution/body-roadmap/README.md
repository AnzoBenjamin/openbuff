# Revised polyglot/body execution plan

The [frozen plan](../../../.agents/sessions/body-capability-review-2026-11-05/PLAN.md) and [specification](../../../.agents/sessions/body-capability-review-2026-11-05/SPEC.md) define 36 cards and 39 completion nodes. The [ledger](ledger.json) records acceptance; planning checkmarks do not replace receipts.

**26 of 39 nodes are accepted; 13 remain open.** R16 closes B17 after verifying real ACP restart continuity, live reconnect and cancellation, remote readiness, and effect-free JSON replay. It renews B19, B20, and the other affected receipts on the final source snapshot. R15 closed B33 and all five RWEB tasks. B21 remains accepted only under the user-authorized reduced Linux scope in [its decision](B21-ACCEPTANCE-20261124.json). See the [checkpoint](STATE.md) for proof and limits.

The [execution registry](execution-plan.json) records all five tasks in the [researcher-web addition](researcher-web-agent-browser.md) as accepted. B33's receipt binds those five receipts and the frozen addendum. The installed CLI, ACP and SDK browser replay and the mounted TUI check cover the selected Linux x64 toolchain, not other platforms or live provider quality.

The registry also includes the user-requested [product audit addendum](product-audit-addendum.md) (PROD, 2026-11-12). It adds acceptance clauses to 13 pending cards, 32 new tasks (N01–N32) and a dispatch order. Wave 1 covers confirmed security issues: project-config credential exfiltration, plan-mode writes, SSRF and project `allow-all`. It also covers silent wrong results, command hangs and orphaned jobs, and missing prompt caching. The addendum does not alter the frozen base plan or graph.

**N01, N02, N04, N05, N08, N09, N10 and N12** are separately accepted in the registry under their documented scope. These eight source-bound receipts are not part of the 39-node base count. N09 closes the local packaging prerequisite; it does not accept B24's broader language matrix.

In a disposable checkout of the matching source, [restore R12 through R16 in order](archive/README.md#r16-current-accepted-ledger) before running the validator. Historical receipts, failures, and context remain in the prior snapshots. Restoration verifies preserved bytes; it does not rerun acceptance checks.
