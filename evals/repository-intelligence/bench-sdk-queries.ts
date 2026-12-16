import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHostReadPolicy } from '@codebuff/common/util/project-path-containment'
import { z } from 'zod'

import { walkProjectDetailed } from '../../packages/indexer/src/file-walker'
import {
  createSourceIndex,
  type OwnedSourceIndex,
  type SourceAnswer,
  type SourceIndexReader,
} from '../../packages/indexer/src/source-index'
import type { RepositoryIntelligenceV2Client } from '../../packages/indexer/src/repository-service-client'
import type { MetadataIndex } from '../../packages/indexer/src/types'
import { runNativeQueryIndex } from '../../sdk/src/tools/query-index'
import type { Question } from './bench-fixtures'
import {
  LocalModelError,
  localModel,
  openLocalModel,
} from './bench-local-model'

const resultSchema = z.tuple([
  z.object({
    type: z.literal('json'),
    value: z.object({
      kind: z.literal('query_index_result'),
      results: z.array(z.object({ path: z.string() })).max(10),
      totalIndexed: z.number().int(),
      status: z.object({
        backend: z.literal('rust-sqlite'),
        ready: z.literal(true),
      }),
    }),
  }),
])

export interface SdkFixture {
  executable: string
  canonicalRoot: string
  maxFiles: number
}

export type QueryResult = {
  paths: string[]
  activeChannels?: string[]
  vectorMethod?: SourceAnswer['vectorMethod']
  omittedChannels?: string[]
  semantic?: string
  modelError?: string
}
export type SdkQuery = (q: Question) => Promise<QueryResult>
export interface SdkQueries {
  client: RepositoryIntelligenceV2Client
  lexical: SdkQuery
  prepareHybrid(pin: string): Promise<{
    query: SdkQuery
    embeddedChunks: number
    model: Awaited<ReturnType<typeof openLocalModel>>
    queryVectors: Map<string, number[]>
  }>
}

// The SDK initializes durable identity in its root. Give it a fresh copy,
// including all the files deliberately omitted by the truncated reference.
async function copyFixture(
  index: MetadataIndex,
  root: string,
  { canonicalRoot, maxFiles }: SdkFixture,
) {
  const original = index.projectRoot
  const parent = path.dirname(original)
  const relative = path.relative(fs.realpathSync(os.tmpdir()), original)
  if (
    canonicalRoot !== original ||
    fs.realpathSync(original) !== original ||
    !relative ||
    relative.startsWith('..') ||
    path.isAbsolute(relative) ||
    [original, parent].every((dir) => {
      const stat = fs.statSync(dir)
      return stat.uid !== process.getuid?.() || Boolean(stat.mode & 0o077)
    })
  )
    throw new Error('Expected an isolated canonical benchmark root')
  if (
    !index.coverage ||
    !index.fileCount ||
    !Number.isSafeInteger(maxFiles) ||
    maxFiles < index.fileCount ||
    (index.coverage.truncated && maxFiles !== index.coverage.maxFiles)
  ) {
    throw new Error('Invalid SDK benchmark coverage')
  }
  const count = index.fileCount + index.coverage.skippedFiles
  const { files, truncated } = await walkProjectDetailed(original, [], count)
  if (truncated || files.length !== count)
    throw new Error('SDK source cohort mismatch')
  fs.mkdirSync(root, { mode: 0o700 })
  for (const { absolutePath, relativePath } of files) {
    if (
      fs.realpathSync(absolutePath) !== absolutePath ||
      ['.git', '.codebuff-index', '.openbuff'].includes(
        relativePath.split('/')[0]!,
      )
    ) {
      throw new Error('Unexpected SDK fixture path')
    }
    const dest = path.join(root, relativePath)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.copyFileSync(absolutePath, dest, fs.constants.COPYFILE_EXCL)
  }
}

export async function withSdkQueries<T>(
  index: MetadataIndex,
  digest: string,
  fixture: SdkFixture,
  run: (sdk: SdkQueries) => Promise<T>,
) {
  const { executable, maxFiles } = fixture
  if (
    !path.isAbsolute(executable) ||
    executable.trim() !== executable ||
    !fs.lstatSync(executable, { throwIfNoEntry: false })?.isFile()
  ) {
    throw new Error('Invalid explicit SDK native executable')
  }
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'e1q-')))
  const root = path.join(temp, 'source')
  const env = {
    OPENBUFF_INTELLIGENCE_BINARY: executable,
    XDG_RUNTIME_DIR: temp,
  }
  const config = { backend: 'rust-sqlite' as const, maxFiles }
  const sources: OwnedSourceIndex[] = []
  let client: RepositoryIntelligenceV2Client | undefined
  try {
    // The production transport falls back to a shared base on long socket
    // paths. Fail before opening it if our private directory would be skipped.
    const socket = path.join(
      temp,
      `ob-v2-${process.getuid?.()}`,
      '0'.repeat(20),
      'service.sock',
    )
    if (Buffer.byteLength(socket) > 100)
      throw new Error('Shorter TMPDIR required for SDK benchmark')
    await copyFixture(index, root, fixture)
    const readPolicy = createHostReadPolicy(root, [])
    const source = createSourceIndex({ root, env, config })
    sources.push(source)
    client = await source.nativeClient!()
    const state = await client.getStatus()
    if (
      typeof state.stateDir !== 'string' ||
      !fs.realpathSync(state.stateDir).startsWith(temp + path.sep)
    ) {
      throw new Error('SDK service outside isolated runtime')
    }
    if (!(await source.reconcile()))
      throw new Error('SDK initial reconciliation failed')
    const basis = await client.getStatus()
    if (
      basis.sourceDigest !== digest ||
      basis.totalIndexed !== index.fileCount
    ) {
      throw new Error('Native/TS source cohort mismatch')
    }

    function bind(
      controller: OwnedSourceIndex,
      model?: Awaited<ReturnType<typeof openLocalModel>>,
    ): SdkQuery {
      return async (q) => {
        // The public projection omits the full digest and the named channels,
        // and translates transport exceptions to a generic tool error. Observe
        // the same call before projection, without issuing an extra query.
        let answer: SourceAnswer | undefined
        let failure: unknown
        const reader: SourceIndexReader = {
          root,
          status: controller.status,
          async query(text, options) {
            try {
              answer = await controller.query(text, options)
              return answer
            } catch (error) {
              failure = error
              throw error
            }
          },
        }
        const output = await runNativeQueryIndex({
          callId: q.id,
          cwd: root,
          readPolicy,
          input: {
            mode: 'search',
            query: q.query,
            limit: 10,
            ...(q.ext && { fileTypes: [q.ext] }),
          },
          binding: {
            config: model ? hybridConfig : config,
            customView: false,
            workspace: root,
            sourceIndex: reader,
            semanticOptIn: Boolean(model),
            embedder: model?.embedder,
          },
        })
        if (failure) throw failure
        const parsed = resultSchema.safeParse(output)
        if (!parsed.success || !answer)
          throw new Error('SDK query_index failed')
        const { value } = parsed.data[0]
        if (
          answer.sourceDigest !== digest ||
          answer.totalIndexed !== index.fileCount ||
          value.totalIndexed !== index.fileCount
        )
          throw new Error('Native/TS source cohort mismatch')
        const coverage = answer.status.coverage
        if (
          !coverage ||
          coverage.maxFiles !== maxFiles ||
          coverage.truncated !== index.coverage!.truncated ||
          coverage.skippedFiles !== index.coverage!.skippedFiles ||
          JSON.stringify(coverage.skippedPrefixes) !==
            JSON.stringify(index.coverage!.skippedPrefixes)
        ) {
          throw new Error('Native/TS SDK file coverage mismatch')
        }
        if (
          answer.livePathOmitted ||
          (!coverage.truncated && answer.status.freshness !== 'verified')
        ) {
          throw new Error('Unverified SDK query_index source')
        }
        const { activeChannels, omittedChannels } = answer
        if (
          !activeChannels ||
          !omittedChannels ||
          activeChannels.includes('vector') !== Boolean(answer.vectorMethod) ||
          (!model && activeChannels.includes('vector'))
        ) {
          throw new Error('Missing or unexpected SDK channel evidence')
        }
        // A response outside the admitted scope must never be hidden by the
        // SDK's result-size or membership checks. Score the actual SDK order.
        if (
          answer.results.length > 10 ||
          answer.results
            .slice(value.results.length)
            .some(
              (r) =>
                !Object.hasOwn(index.files, r.path) ||
                (q.ext && !r.path.endsWith(`.${q.ext}`)),
            ) ||
          value.results.some((r, i) => r.path !== answer!.results[i]?.path)
        ) {
          throw new Error(
            'SDK projection concealed a scope or ranking violation',
          )
        }
        return {
          paths: value.results.map((r) => r.path),
          activeChannels,
          omittedChannels,
          ...(answer.vectorMethod && { vectorMethod: answer.vectorMethod }),
          semantic: answer.status.semantic,
          ...(model?.failure && { modelError: model.failure.message }),
        }
      }
    }

    const hybridConfig = {
      ...config,
      semantic: { enabled: true, model: localModel },
    }
    return await run({
      client,
      lexical: bind(source),
      async prepareHybrid(pin) {
        const model = await openLocalModel(pin)
        const queryVectors = new Map<string, number[]>()
        let recording = false
        const embedder = Object.assign(async (texts: string[]) => {
          const vectors = await model.embedder(texts)
          if (recording && texts.length === 1 && !queryVectors.has(texts[0]!)) {
            queryVectors.set(texts[0]!, vectors[0]!)
          }
          return vectors
        }, model.embedder)
        const hybrid = createSourceIndex({
          root,
          env,
          config: hybridConfig,
          embedder,
        })
        sources.push(hybrid)
        if ((await hybrid.nativeClient!()) !== client)
          throw new Error('SDK hybrid service changed')
        let remaining = Infinity
        while (remaining) {
          const next = await hybrid.warmVectors()
          if (!Number.isSafeInteger(next) || next < 0 || next >= remaining) {
            throw new LocalModelError('vector-warmup-stalled')
          }
          remaining = next
        }
        if (!model.embedded || (await hybrid.status()).semantic !== 'ready') {
          throw new LocalModelError('no-warm-vectors')
        }
        const search = bind(hybrid, model)
        let warmed = false
        return {
          async query(q) {
            recording = warmed
            const result = await search(q)
            warmed = true
            return result
          },
          queryVectors,
          embeddedChunks: model.embedded,
          model,
        }
      },
    })
  } finally {
    // Only this fixture owns this service. close() drains each controller's
    // lease, while shutdown() also stops its standalone Rust process.
    try {
      await client?.shutdown()
    } finally {
      try {
        await Promise.all(sources.map((source) => source.close()))
      } finally {
        fs.rmSync(temp, { recursive: true, force: true })
      }
    }
  }
}
