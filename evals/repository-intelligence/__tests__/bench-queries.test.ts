import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildMetadataIndex } from '../../../packages/indexer/src/metadata-indexer'
import { measureCorpus, resolveWorkload } from '../bench'
import { generatePolyglot, generateSmall } from '../bench-fixtures'
import {
  confirmHybrid,
  confirmedHybridLatency,
  localModelPin,
  verifyLocalModel,
} from '../bench-local-model'
import { measureQueries, sourceDigest } from '../bench-queries'
import { summarizeLatencies } from '../schemas'

const executable = ['release', 'debug']
  .map((build) =>
    path.resolve(
      import.meta.dir,
      `../../../rust/target/${build}/openbuff-intelligence`,
    ),
  )
  .find((file) => fs.existsSync(file))
const native = test.skipIf(
  process.platform === 'win32' ||
    (!executable && process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE !== '1'),
)
const questions = [
  { id: 'ts', query: 'CountInvoices', relevant: [{ path: 'a.ts' }], ext: 'ts' },
  { id: 'py', query: 'CountInvoices', relevant: [{ path: 'b.py' }], ext: 'py' },
]
const workload = { seed: 123, queries: 5 }

async function fixture(maxFiles = 3) {
  const temp = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'e1-test-')),
  )
  const root = path.join(temp, 'source')
  fs.mkdirSync(root)
  fs.writeFileSync(
    path.join(root, 'a.ts'),
    'export function CountInvoices() {}\n',
  )
  fs.writeFileSync(path.join(root, 'b.py'), 'def CountInvoices(): pass\n')
  fs.writeFileSync(path.join(root, 'c.ts'), 'export const Other = 1\n')
  const index = await buildMetadataIndex(root, { maxFiles })
  return {
    temp,
    root,
    index,
    remove: () => fs.rmSync(temp, { recursive: true, force: true }),
  }
}

describe('E1 production SDK query measurements', () => {
  test('portable reference never claims an SDK sample or hybrid latency', async () => {
    const { index, remove } = await fixture()
    try {
      const result = await measureQueries(index, questions, undefined, workload)
      expect(result.candidate).toBeUndefined()
      expect(result.reference.attempts).toHaveLength(5)
      expect(result.hybrid.status).toBe('disabled')
      expect(result.hybrid.attempts).toEqual([])
      expect(result.hybrid).not.toHaveProperty('warmHybridLatency')
      const requested = await measureQueries(index, questions, undefined, {
        ...workload,
        localModelSha256: sourceDigest(index).slice(7),
      })
      expect(requested.hybrid).toMatchObject({
        status: 'unavailable',
        reason: 'native-unavailable',
        attempts: [],
      })
      expect(requested.hybrid).not.toHaveProperty('warmHybridLatency')
      await expect(
        measureQueries(index, questions, undefined, {
          ...workload,
          localModelSha256: 'not-pinned',
        }),
      ).rejects.toThrow(/SHA-256/)
    } finally {
      remove()
    }
  })

  for (const capped of [false, true]) {
    native(
      `starts interactions after SDK cleanup and rejects changed ${capped ? 'capped' : 'full'} source bytes`,
      async () => {
        const temp = fs.realpathSync(
          fs.mkdtempSync(path.join(os.tmpdir(), 'e1-phases-')),
        )
        try {
          const root = path.join(temp, 'source')
          const corpus = capped
            ? { ...generatePolyglot(root, 180), corpusId: 'polyglot-truncated-cap' }
            : generateSmall(root)
          const index = await buildMetadataIndex(root, { maxFiles: capped ? 120 : 60 })
          const target = path.join(root, Object.keys(index.files)[0]!)
          const original = fs.readFileSync(target)
          const changed = Buffer.from(original)
          changed[0] = original[0] === 65 ? 66 : 65
          fs.writeFileSync(path.join(temp, 'replacement'), changed)
          fs.symlinkSync(target, path.join(temp, 'target'))
          fs.symlinkSync(executable!, path.join(temp, 'native'))
          // Replace bytes only at interaction startup. The SDK's private
          // runtime must already have been removed by then.
          const wrapper = path.join(temp, 'trace')
          fs.writeFileSync(
            wrapper,
            `#!/bin/sh
set -eu
base=$(dirname "$0")
case "$2" in
  */e1-svc-*)
    echo interaction >> "$base/order"
    if [ -f "$base/runtime" ] && [ -d "$(cat "$base/runtime")" ]; then
      echo overlap >> "$base/order"
    fi
    cp "$base/replacement" "$base/target"
    ;;
  *)
    echo sdk >> "$base/order"
    echo "$2" > "$base/runtime"
    ;;
esac
exec "$base/native" "$@"
`,
            { mode: 0o700 },
          )
          await expect(
            measureCorpus(corpus, index, resolveWorkload({}), wrapper, undefined, [
              corpus.questions[0]!,
            ]),
          ).rejects.toThrow('Interaction source cohort mismatch')
          expect(fs.readFileSync(path.join(temp, 'order'), 'utf8')).toBe(
            'sdk\ninteraction\n',
          )
          expect(fs.readFileSync(target)).toEqual(changed)
        } finally {
          fs.rmSync(temp, { recursive: true, force: true })
        }
      },
      30_000,
    )
  }

  native(
    'times SDK calls without an interaction client and preserves the cap, filters, and all labels',
    async () => {
      const { index, root, temp, remove } = await fixture(2)
      const sdk = { canonicalRoot: root, executable: executable!, maxFiles: 2 }
      try {
        const result = await measureQueries(index, questions, sdk, workload)
        expect(result.sourceDigest).toBe(sourceDigest(index))
        expect(result.candidate).toMatchObject({
          path: 'sdk.query_index',
          recallAt10: 1,
          filterViolations: 0,
          warmLexicalLatency: { samples: 5 },
        })
        expect(result.candidate!.observations).toHaveLength(2)
        expect(result.candidate!.attempts.map((a) => a.queryId)).toEqual(
          result.reference.attempts.map((a) => a.queryId),
        )
        for (const sample of result.candidate!.attempts) {
          expect(sample.activeChannels).toContain('lexical')
          expect(sample.omittedChannels).toContain('vector:disabled')
          expect(sample.elapsedMs).toBeGreaterThan(0)
        }
        expect(result.candidate!.warmLexicalLatency).toEqual(
          summarizeLatencies(
            result.candidate!.attempts.map((a) => a.elapsedMs),
          ),
        )
        expect(result.hybrid.status).toBe('disabled')
        const comparisons = result.ablations!
        expect(comparisons.rows.map((r) => r.queryId)).toEqual(['ts', 'py'])
        for (const row of comparisons.rows) {
          expect(row.lexical).toEqual(row.text)
          expect(row.symbol).toEqual(row.sdk)
          expect(row.reranked).toEqual(row.ts)
          expect(row.graph).toEqual([])
          expect(row.vector).toBeNull()
          expect(row.vectorMethod).toBeNull()
        }
        expect(comparisons.hnswRecallAt10).toBeUndefined()
        expect(comparisons.retrievalPaths).not.toContain('vector')
        expect(fs.existsSync(path.join(root, '.codebuff-index'))).toBe(false)
        // A matching file count cannot conceal differing source bytes.
        const old = index.files['a.ts']!.hash
        index.files['a.ts']!.hash =
          old.slice(0, -1) + (old.endsWith('0') ? '1' : '0')
        await expect(
          measureQueries(index, questions, sdk, workload),
        ).rejects.toThrow('source cohort mismatch')
        index.files['a.ts']!.hash = old
        await expect(
          measureQueries(index, questions, { ...sdk, maxFiles: 3 }, workload),
        ).rejects.toThrow(/coverage|cohort/)
        await expect(
          measureQueries(
            index,
            questions,
            { ...sdk, canonicalRoot: temp },
            workload,
          ),
        ).rejects.toThrow(/root/)
        await expect(
          measureQueries(
            index,
            questions,
            { ...sdk, executable: path.join(temp, 'absent') },
            workload,
          ),
        ).rejects.toThrow(/binary|BINARY|executable/)
      } finally {
        remove()
      }
    },
    30_000,
  )
})

describe('E1 local hybrid evidence', () => {
  test('requires an explicit SHA-256 and cannot select an endpoint or a different model', () => {
    expect(localModelPin({})).toBeUndefined()
    for (const bad of [
      '',
      'qwen3-embedding:0.6b',
      'http://remote',
      '0'.repeat(64),
      'x'.repeat(64),
    ]) {
      expect(() =>
        localModelPin({ OPENBUFF_BENCH_QWEN3_EMBEDDING_SHA256: bad }),
      ).toThrow(/SHA-256/)
    }
    const pin = '0123456789abcdef'.repeat(4)
    expect(localModelPin({ OPENBUFF_BENCH_QWEN3_EMBEDDING_SHA256: pin })).toBe(
      pin,
    )
    const info = {
      name: 'qwen3-embedding:0.6b',
      digest: pin,
      details: { format: 'gguf' },
    }
    expect(() => verifyLocalModel({ models: [info] }, pin)).not.toThrow()
    expect(() => verifyLocalModel({ models: [] }, pin)).toThrow()
    expect(() =>
      verifyLocalModel(
        { models: [{ ...info, digest: pin.split('').reverse().join('') }] },
        pin,
      ),
    ).toThrow()
    expect(() =>
      verifyLocalModel({ models: [{ ...info, remote_model: 'cloud' }] }, pin),
    ).toThrow()
    expect(() =>
      verifyLocalModel(
        { models: [{ ...info, remote_host: 'https://remote' }] },
        pin,
      ),
    ).toThrow()
    expect(() => verifyLocalModel({ models: [info, info] }, pin)).toThrow()
  })

  test('a partial or degraded series cannot produce hybrid percentiles', () => {
    const first = {
      activeChannels: ['lexical', 'vector'],
      omittedChannels: [],
      semantic: 'ready',
      elapsedMs: 27,
    }
    const late = { ...first, elapsedMs: 16000 }
    expect(confirmedHybridLatency([], 0)).toBeUndefined()
    expect(confirmedHybridLatency([first], 2)).toBeUndefined()
    expect(
      confirmedHybridLatency(
        [first, { ...late, omittedChannels: ['vector:empty'] }],
        2,
      ),
    ).toBeUndefined()
    expect(
      confirmedHybridLatency([first, { elapsedMs: 32 }], 2),
    ).toBeUndefined()
    expect(confirmedHybridLatency([first, late], 2)).toEqual(
      summarizeLatencies([27, 16000]),
    )
  })

  test('requires both named channels on every sample, with no omissions or semantic fallback', () => {
    const evidence = {
      activeChannels: ['lexical', 'vector'],
      omittedChannels: [],
      semantic: 'ready',
    }
    expect(confirmHybrid(evidence)).toBe(true)
    expect(
      confirmHybrid({ ...evidence, activeChannels: ['lexical', 'graph'] }),
    ).toBe(false)
    expect(confirmHybrid({ ...evidence, activeChannels: ['vector'] })).toBe(
      false,
    )
    expect(
      confirmHybrid({ ...evidence, omittedChannels: ['vector:empty'] }),
    ).toBe(false)
    expect(confirmHybrid({ ...evidence, semantic: 'unavailable' })).toBe(false)
  })
})
