import { afterEach, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLiveProducerHost } from '../services/live-producer-host'
import { createNodeFileSystem } from '../tools/node-filesystem'
import { authenticatedHostFixture } from './authenticated-host-fixture'
import { createSourceIndex } from '@codebuff/indexer/source-index'
import type { CodebuffSpawn } from '@codebuff/common/types/spawn'

const cleanup: Array<() => void | Promise<void>> = []
const nodeSpawner: CodebuffSpawn = (command, argv, options) =>
  spawn(command, argv ?? [], options ?? {})
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
function fixture() {
  const temporary = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-sdk-producer-')),
  )
  cleanup.push(() => fs.rmSync(temporary, { recursive: true, force: true }))
  const root = path.join(temporary, 'project')
  const bin = path.join(temporary, 'install', 'bin')
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"fixture"}')
  fs.writeFileSync(
    path.join(root, 'src/main.ts'),
    'export function invoice() {}\n',
  )
  fs.writeFileSync(
    path.join(root, 'src/helper.ts'),
    'export const helper = 1\n',
  )
  return { root, bin }
}
const nativeExecutable = fileURLToPath(
  new URL('../../../rust/target/debug/openbuff-intelligence', import.meta.url),
)
test.skipIf(!fs.existsSync(nativeExecutable) || process.platform === 'win32')(
  'source attachment dispatches an authenticated SDK host, enriches Rust, refreshes edits and detaches independently',
  async () => {
    const { root, bin } = fixture()
    fs.writeFileSync(
      path.join(bin, 'typescript-language-server'),
      `#!${process.execPath}\nimport ${JSON.stringify(protocol)}\n`,
      { mode: 0o700 },
    )
    const environment = { PATH: bin, HOME: os.homedir() }
    const authority = authenticatedHostFixture(root, {
      environment,
      spawn: nodeSpawner,
    })
    cleanup.push(() => authority.close())
    const host = createLiveProducerHost({
      cwd: root,
      fs: createNodeFileSystem(),
      spawn: nodeSpawner,
      environment,
      resourceFactory: authority.lspResources,
      executionContext: (signal) => ({
        execution: authority.context.execution,
        signal,
      }),
    })
    cleanup.push(() => host.dispose())
    let runs = 0
    const source = createSourceIndex({
      root,
      config: { backend: 'rust-sqlite' },
      env: { OPENBUFF_INTELLIGENCE_BINARY: nativeExecutable },
    })
    cleanup.push(() => source.close())
    expect(
      (await source.query('invoice', { timeoutMs: 5_000 })).status.backend,
    ).toBe('rust-sqlite')
    expect(runs).toBe(0)
    const release = source.attachProducerHost({
      discover: host.discover,
      run: async (request) => {
        runs++
        return host.run(request)
      },
    })
    cleanup.push(release)
    const ready = async () => {
      const deadline = performance.now() + 3_000
      while (
        source.producerCapabilities().find((c) => c.language === 'typescript')
          ?.activeTier !== 'precise'
      ) {
        if (performance.now() >= deadline)
          throw Error(
            `Producer did not become precise: ${JSON.stringify(source.producerCapabilities())}`,
          )
        await Bun.sleep(10)
      }
    }
    await source.query('invoice', { timeoutMs: 5_000 })
    await ready()
    expect(runs).toBe(1)
    const client = await source.nativeClient!()
    const graph = await client.query({ mode: 'neighbors', from: 'src/main.ts' })
    expect(graph.edges).toContainEqual(
      expect.objectContaining({
        layer: 'scip',
        producer: 'lsp:typescript',
        to: 'src/helper.ts',
      }),
    )
    // A precise publication changes retrieval generation, not source bytes.
    await source.query('invoice', { timeoutMs: 5_000 })
    await Bun.sleep(80)
    expect(runs).toBe(1)
    fs.writeFileSync(
      path.join(root, 'src/helper.ts'),
      'export const updated = 2\n',
    )
    await source.changed({
      changedPaths: ['src/helper.ts'],
      deletedPaths: [],
      complete: true,
    })
    expect(
      source.producerCapabilities().find((c) => c.language === 'typescript')
        ?.activeTier,
    ).toBe('structural')
    await source.reconcile()
    await ready()
    expect(runs).toBe(2)
    await release()
    expect(source.producerCapabilities()).toEqual([])
    fs.writeFileSync(
      path.join(root, 'src/helper.ts'),
      'export const detached = 3\n',
    )
    await source.changed({
      changedPaths: ['src/helper.ts'],
      deletedPaths: [],
      complete: true,
    })
    await source.query('invoice', { timeoutMs: 5_000 })
    await Bun.sleep(80)
    expect(runs).toBe(2)
  },
  15_000,
)

test.skipIf(
  !fs.existsSync('/usr/bin/clangd') ||
    !fs.existsSync(nativeExecutable) ||
    process.platform === 'win32',
)(
  'installed clangd crosses SDK execution admission and source attachment into the Rust graph',
  async () => {
    const { root } = fixture()
    fs.rmSync(path.join(root, 'src'), { recursive: true })
    fs.writeFileSync(
      path.join(root, 'main.c'),
      '#include "helper.h"\nint main(void) { return invoice(); }\n',
    )
    fs.writeFileSync(path.join(root, 'helper.h'), 'int invoice(void);\n')
    fs.writeFileSync(
      path.join(root, 'compile_commands.json'),
      JSON.stringify([
        {
          directory: root,
          file: path.join(root, 'main.c'),
          arguments: ['clang', '-c', 'main.c'],
        },
      ]),
    )
    const environment = { PATH: '/usr/bin:/bin', HOME: os.homedir() }
    const launches: string[] = []
    const spawnSource: CodebuffSpawn = (command, argv, options) => {
      launches.push(command)
      return nodeSpawner(command, argv, options)
    }
    const authority = authenticatedHostFixture(root, {
      environment,
      spawn: spawnSource,
    })
    cleanup.push(() => authority.close())
    const host = createLiveProducerHost({
      cwd: root,
      fs: createNodeFileSystem(),
      spawn: spawnSource,
      environment,
      resourceFactory: authority.lspResources,
      executionContext: (signal) => ({
        execution: authority.context.execution,
        signal,
      }),
    })
    cleanup.push(() => host.dispose())
    const source = createSourceIndex({
      root,
      config: { backend: 'rust-sqlite' },
      env: { OPENBUFF_INTELLIGENCE_BINARY: nativeExecutable },
    })
    cleanup.push(() => source.close())
    const release = source.attachProducerHost({
      discover: host.discover,
      run: (request) =>
        host.run({
          ...request,
          probes: [
            {
              relativePath: 'main.c',
              line: 1,
              character: 25,
              symbolName: 'invoice',
            },
          ],
        }),
    })
    cleanup.push(release)
    await source.query('invoice', { timeoutMs: 5_000 })
    const deadline = performance.now() + 5_000
    while (
      source.producerCapabilities().find((c) => c.language === 'c')
        ?.activeTier !== 'precise'
    ) {
      if (performance.now() > deadline)
        throw Error(JSON.stringify(source.producerCapabilities()))
      await Bun.sleep(10)
    }
    expect(launches).toEqual(['clangd'])
    const graph = await (
      await source.nativeClient!()
    ).query({ mode: 'neighbors', from: 'main.c' })
    expect(graph.edges).toContainEqual(
      expect.objectContaining({
        from: 'main.c',
        to: 'helper.h',
        layer: 'scip',
        producer: 'lsp:c',
      }),
    )
  },
  15_000,
)

const protocol = fileURLToPath(
  new URL(
    '../../../packages/indexer/src/__tests__/fixtures/producer-lsp.mjs',
    import.meta.url,
  ),
)

test('SDK producer uses authenticated LSP resource admission and returns live precise edges', async () => {
  const { root, bin } = fixture()
  const installed = path.join(bin, 'typescript-language-server')
  fs.writeFileSync(
    installed,
    `#!${process.execPath}\nimport ${JSON.stringify(protocol)}\n`,
    { mode: 0o700 },
  )
  const attempts: string[] = []
  const spawnSource: CodebuffSpawn = (command, argv, options) => {
    attempts.push(command)
    return spawn(command, argv ?? [], options ?? {})
  }
  const environment = { PATH: bin, HOME: os.homedir() }
  const authority = authenticatedHostFixture(root, {
    environment,
    spawn: spawnSource,
  })
  cleanup.push(() => authority.close())
  const host = createLiveProducerHost({
    cwd: root,
    fs: createNodeFileSystem(),
    spawn: spawnSource,
    environment,
    resourceFactory: authority.lspResources,
    executionContext: (signal) => ({
      execution: authority.context.execution,
      signal,
    }),
  })
  cleanup.push(() => host.dispose())
  const signal = new AbortController().signal
  expect(await host.discover('typescript', root, signal)).toMatchObject({
    available: true,
    producerId: 'lsp:typescript',
  })
  expect(attempts).toEqual([])
  const result = await host.run({
    projectRoot: root,
    language: 'typescript',
    relativePaths: ['src/main.ts'],
    signal,
  })
  expect(result.status).toBe('ok')
  expect(result.edges).toContainEqual(
    expect.objectContaining({
      from: 'src/main.ts',
      to: 'src/helper.ts',
      confidence: 'precise',
    }),
  )
  expect(attempts).toHaveLength(1)
  const again = await host.run({
    projectRoot: root,
    language: 'typescript',
    relativePaths: ['src/main.ts'],
    signal,
  })
  expect(again.status).toBe('ok')
  expect(attempts).toHaveLength(1)
})

test('SDK producer refuses project PATH executables and reports absent toolchains without execution', async () => {
  const { root, bin } = fixture()
  const projectBin = path.join(root, 'bin')
  fs.mkdirSync(projectBin)
  fs.writeFileSync(
    path.join(projectBin, 'typescript-language-server'),
    '#!/bin/sh\nexit 99\n',
    { mode: 0o700 },
  )
  let starts = 0
  const spawnSource: CodebuffSpawn = () => {
    starts++
    throw Error('must never spawn')
  }
  const environment = {
    PATH: `${projectBin}${path.delimiter}${bin}`,
    HOME: os.homedir(),
  }
  const authority = authenticatedHostFixture(root, {
    environment,
    spawn: spawnSource,
  })
  cleanup.push(() => authority.close())
  const host = createLiveProducerHost({
    cwd: root,
    fs: createNodeFileSystem(),
    spawn: spawnSource,
    environment,
    resourceFactory: authority.lspResources,
    executionContext: (signal) => ({
      execution: authority.context.execution,
      signal,
    }),
  })
  cleanup.push(() => host.dispose())
  expect(
    await host.discover('typescript', root, new AbortController().signal),
  ).toMatchObject({
    available: false,
    reason: 'project-local-language-server-requires-explicit-host-selection',
  })
  const absent = await host.run({
    projectRoot: root,
    language: 'rust',
    relativePaths: [],
  })
  expect(absent.status).toBe('unavailable')
  expect(absent.reason).toBe('language-server-not-installed')
  expect(starts).toBe(0)
})

test('SDK producer native execution refusal never reaches the process adapter', async () => {
  const { root, bin } = fixture()
  fs.writeFileSync(
    path.join(bin, 'typescript-language-server'),
    '#!/bin/sh\nexit 99\n',
    { mode: 0o700 },
  )
  let starts = 0
  const spawnSource: CodebuffSpawn = () => {
    starts++
    throw Error('must never spawn')
  }
  const environment = { PATH: bin }
  const authority = authenticatedHostFixture(root, {
    environment,
    spawn: spawnSource,
  })
  cleanup.push(() => authority.close())
  const host = createLiveProducerHost({
    cwd: root,
    fs: createNodeFileSystem(),
    spawn: spawnSource,
    environment,
    resourceFactory: () => ({
      ok: false,
      reason: 'unavailable',
      cause: 'native execution host refused this producer',
    }),
    executionContext: (signal) => ({
      execution: authority.context.execution,
      signal,
    }),
  })
  cleanup.push(() => host.dispose())
  const result = await host.run({
    projectRoot: root,
    language: 'typescript',
    relativePaths: ['src/main.ts'],
  })
  expect(result.status).toBe('refused')
  expect(result.reason).toContain('native execution host refused this producer')
  expect(starts).toBe(0)
})
