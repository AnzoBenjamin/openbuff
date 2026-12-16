import { expect, test } from 'bun:test'
import { generateKeyPairSync, sign } from 'node:crypto'

import {
  measureProviderUsage,
  verifySignedReceipt,
  scoreOutcome,
} from '../paired-live-evidence'

// Offline protocol examples in memory only. Never write or submit as live data.
const model = {
  providerId: 'local',
  modelId: 'fixture',
  family: 'test',
  modelSha256: 'c'.repeat(64),
}
const call = {
  ...model,
  seed: 3,
  requestSha256: 'a'.repeat(64),
  inputTokens: 12,
  outputTokens: 7,
  totalTokens: 19,
  costUsd: 0.012,
  costSource: 'provider',
  complete: true,
}

test('sums each settled provider request once, including retries, and verifies routing', () => {
  const again = { ...call, requestSha256: 'b'.repeat(64) }
  const seen = new Set<string>()
  expect(measureProviderUsage(model, 3, [call, again], seen)).toMatchObject({
    requests: 2,
    inputTokens: 24,
    outputTokens: 14,
    tokens: 38,
    costUsd: 0.024,
  })
  expect(() => measureProviderUsage(model, 3, [again], seen)).toThrow()
  expect(() => measureProviderUsage(model, 3, [], new Set())).toThrow()
  expect(() =>
    measureProviderUsage(model, 3, [call, call], new Set()),
  ).toThrow()
  for (const changed of [
    { seed: 2 },
    { family: 'wrong' },
    { modelId: 'fallback' },
    { modelSha256: 'd'.repeat(64) },
    { providerId: 'other' },
    { totalTokens: 18 },
    { outputTokens: -1 },
    { inputTokens: undefined },
    { costUsd: 0 },
    { costUsd: undefined },
    { costUsd: Infinity },
    { costSource: 'estimate' },
    { complete: false },
    { totalTokens: 19.1 },
    { rawContent: 'not allowed' },
  ])
    expect(() =>
      measureProviderUsage(model, 3, [{ ...call, ...changed }], new Set()),
    ).toThrow()
})

test('verifies the external signing key and request binding, rejects unsigned and replayed data', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const body = { requestDigest: 'a'.repeat(64), outcome: 'failed' }
  const signature = sign(
    null,
    Buffer.from(JSON.stringify(body)),
    privateKey,
  ).toString('base64')
  const receipt = { body, signature }
  expect(verifySignedReceipt(publicKey, body.requestDigest, receipt)).toEqual(
    body,
  )
  expect(() =>
    verifySignedReceipt(publicKey, 'b'.repeat(64), receipt),
  ).toThrow()
  expect(() =>
    verifySignedReceipt(publicKey, body.requestDigest, body),
  ).toThrow()
  expect(() =>
    verifySignedReceipt(publicKey, body.requestDigest, {
      ...receipt,
      body: { ...body, outcome: 'changed' },
    }),
  ).toThrow()
  expect(() =>
    verifySignedReceipt(
      generateKeyPairSync('ed25519').publicKey,
      body.requestDigest,
      receipt,
    ),
  ).toThrow()
})

test('requires both checks, preserves failures, and applies every ceiling even on reported completion', () => {
  const limits = { tokens: 10, costUsd: 1, elapsedMs: 100 }
  const measured = { tokens: 10, costUsd: 1, latencyMs: 90 }
  const checks = {
    termination: 'completed',
    hidden: 'passed',
    regression: 'passed',
    protectedTestsChanged: false,
    harnessChanged: false,
    firstPass: true,
  } as const
  expect(scoreOutcome(checks, measured, limits)).toMatchObject({
    success: true,
    firstPassSuccess: true,
  })
  for (const delta of [{ tokens: 11 }, { costUsd: 1.1 }, { latencyMs: 101 }]) {
    expect(
      scoreOutcome(checks, { ...measured, ...delta }, limits),
    ).toMatchObject({
      success: false,
      firstPassSuccess: false,
      tampered: false,
    })
  }
  for (const change of [
    { termination: 'timeout' },
    { termination: 'agent-error' },
    { termination: 'budget-exhausted' },
    { hidden: 'failed' },
    { regression: 'failed' },
    { protectedTestsChanged: true },
    { harnessChanged: true },
  ])
    expect(
      scoreOutcome({ ...checks, ...change }, measured, limits).success,
    ).toBeFalse()
  expect(() =>
    scoreOutcome({ ...checks, hidden: undefined }, measured, limits),
  ).toThrow()
})
