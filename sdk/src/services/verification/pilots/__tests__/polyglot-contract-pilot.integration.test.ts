import { describe, expect, test } from 'bun:test'
import path from 'node:path'

import {
  expectedMatrixCellPass,
  runCPythonAbiPilot,
  runOrderContractPilot,
} from '../polyglot-contract-runner'

const REPO_ROOT = path.resolve(import.meta.dir, '../../../../../..')
const ORDER_CONTRACT_FIXTURE = path.join(REPO_ROOT, 'test/fixtures/polyglot/order-contract')
const C_PYTHON_ABI_FIXTURE = path.join(REPO_ROOT, 'test/fixtures/polyglot/c-python-abi')

describe('TV-08B cross-language polyglot contract repair pilot', () => {
  test('order-contract: full 8-cell matrix + binding metadata discovery + ingress adapter backward compatibility', async () => {
    const report = await runOrderContractPilot({
      fixtureRoot: ORDER_CONTRACT_FIXTURE,
      requireBackwardCompatibility: true,
    })

    expect(report.result.outcome).toBe('pass')
    expect(report.discoveryComplete).toBe(true)
    expect(report.discoveredOwnerIds).toContain('binding-only-analytics-reader')
    expect(report.bindingMetadataConsumers).toContain('binding-only-analytics-reader')
    expect(report.generatorInSync).toBe(true)
    expect(report.tsClientTypechecked).toBe(true)
    expect(report.unitTestsPassed).toEqual({ python: true, rust: true })
    expect(report.matrix).toHaveLength(8)

    // Verify every cell against the protected truth table
    for (const cell of report.matrix) {
      expect(cell.passed).toBe(
        expectedMatrixCellPass(cell.producer, cell.service, cell.client, false),
      )
      for (const edge of cell.boundaryDigests) {
        expect(edge.matched).toBe(true)
      }
    }

    // Specific contract observations:
    // Old->Old->Old passes; Old->New->New fails without adapter; New->Old->Old passes (permissive v1);
    // New->Old->New fails (v1 drops sourceRevision); New->New->New passes.
    const find = (p: 'v1' | 'v2', s: 'v1' | 'v2', c: 'v1' | 'v2') =>
      report.matrix.find((m) => m.producer === p && m.service === s && m.client === c)!

    expect(find('v1', 'v1', 'v1').passed).toBe(true)
    expect(find('v1', 'v2', 'v2').passed).toBe(false)
    expect(find('v2', 'v1', 'v1').passed).toBe(true)
    expect(find('v2', 'v1', 'v2').passed).toBe(false)
    expect(find('v2', 'v2', 'v2').passed).toBe(true)

    // Versioned ingress adapter repairs legacy v1 producer -> v2 service -> v2 client
    expect(report.adapterLegacyToV2?.passed).toBe(true)
    expect(report.adapterLegacyToV2?.rowCount).toBe(2)
  }, 60_000)

  test('order-contract negative controls: incomplete discovery, substituted bytes, skipped read, stale generator, missing tool, unmodified client, mid-graph cancel', async () => {
    // 1. Incomplete discovery (missing binding-metadata consumer) blocks combined claim
    const incompleteDiscovery = await runOrderContractPilot({
      fixtureRoot: ORDER_CONTRACT_FIXTURE,
      discoveredOwnerIds: ['schema-v1', 'schema-v2', 'python-producer', 'rust-service'],
    })
    expect(incompleteDiscovery.result.outcome).toBe('inconclusive')
    expect(incompleteDiscovery.missingOwners).toContain('binding-only-analytics-reader')

    // 2. Substituted bytes under identical edge name fail certification
    const tampered = await runOrderContractPilot({
      fixtureRoot: ORDER_CONTRACT_FIXTURE,
      injectFailure: { substituteBytesAtEdge: 'python->rust' },
    })
    expect(tampered.result.outcome).toBe('fail')
    expect(tampered.matrix.some((c) => c.stageFailed === 'digest-mismatch')).toBe(true)

    // 3. Skipped consumer read fails certification
    const skipped = await runOrderContractPilot({
      fixtureRoot: ORDER_CONTRACT_FIXTURE,
      injectFailure: { skipConsumerRead: true },
    })
    expect(skipped.result.outcome).toBe('fail')

    // 4. Stale generated client fails certification
    const staleGen = await runOrderContractPilot({
      fixtureRoot: ORDER_CONTRACT_FIXTURE,
      injectFailure: { staleGeneratedClient: true },
    })
    expect(staleGen.result.outcome).toBe('fail')
    expect(staleGen.generatorInSync).toBe(false)

    // 5. Missing toolchain fails closed as unavailable
    const missingTool = await runOrderContractPilot({
      fixtureRoot: ORDER_CONTRACT_FIXTURE,
      injectFailure: { missingTool: 'cargo' },
    })
    expect(missingTool.result.outcome).toBe('unavailable')

    // 6. Leaving client unmodified on v1 fails certification
    const unmodifiedClient = await runOrderContractPilot({
      fixtureRoot: ORDER_CONTRACT_FIXTURE,
      injectFailure: { leaveClientOnV1: true },
    })
    expect(unmodifiedClient.result.outcome).toBe('fail')

    // 7. Mid-graph cancellation reports cancelled (never passes)
    const cancelled = await runOrderContractPilot({
      fixtureRoot: ORDER_CONTRACT_FIXTURE,
      injectFailure: { cancelMidGraph: true },
    })
    expect(cancelled.result.outcome).toBe('cancelled')
  }, 60_000)

  test('c-python-abi: matched v1/v2 pass with verified binary SHA-256; mismatched ABI, substituted bytes, leaked C source, and missing compiler fail', () => {
    const v1Match = runCPythonAbiPilot({
      fixtureRoot: C_PYTHON_ABI_FIXTURE,
      producerVersion: 1,
      consumerExpectedVersion: 1,
    })
    expect(v1Match.result.outcome).toBe('pass')
    expect(v1Match.digestMatched).toBe(true)
    expect(v1Match.producedBinarySha256).toBe(v1Match.consumerLoadedSha256)

    const v2Match = runCPythonAbiPilot({
      fixtureRoot: C_PYTHON_ABI_FIXTURE,
      producerVersion: 2,
      consumerExpectedVersion: 2,
    })
    expect(v2Match.result.outcome).toBe('pass')
    expect(v2Match.digestMatched).toBe(true)

    // Breaking ABI change: C producer upgraded to v2 while Python consumer still expects v1 struct layout
    const abiMismatch = runCPythonAbiPilot({
      fixtureRoot: C_PYTHON_ABI_FIXTURE,
      producerVersion: 2,
      consumerExpectedVersion: 1,
    })
    expect(abiMismatch.result.outcome).toBe('fail')
    expect(abiMismatch.digestMatched).toBe(true)

    // Substituted binary under identical filename caught by host-observed SHA-256 check
    const substituted = runCPythonAbiPilot({
      fixtureRoot: C_PYTHON_ABI_FIXTURE,
      producerVersion: 2,
      consumerExpectedVersion: 1,
      injectFailure: { substituteWrongBinary: true },
    })
    expect(substituted.result.outcome).toBe('fail')
    expect(substituted.digestMatched).toBe(false)

    // Leaked C source in consumer root fails isolation check
    const leakedSource = runCPythonAbiPilot({
      fixtureRoot: C_PYTHON_ABI_FIXTURE,
      producerVersion: 1,
      consumerExpectedVersion: 1,
      injectFailure: { leakCSourceToConsumer: true },
    })
    expect(leakedSource.result.outcome).toBe('fail')

    // Missing compiler reports unavailable
    const missingCompiler = runCPythonAbiPilot({
      fixtureRoot: C_PYTHON_ABI_FIXTURE,
      producerVersion: 1,
      consumerExpectedVersion: 1,
      injectFailure: { missingCompiler: true },
    })
    expect(missingCompiler.result.outcome).toBe('unavailable')
  })
})
