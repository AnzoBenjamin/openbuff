import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { validateSingleAgent } from '@codebuff/common/templates/agent-validation'
import {
  bundleSha256,
  defaultTrustedBundleStore,
  resolveTrustedBundleHandleSteps,
  trustedBundleFile,
} from '@codebuff/common/templates/trusted-bundle'

import { loadLocalAgents } from '../agents/load-agents'
import { buildTrustedBundle } from '../agents/trusted-bundle-builder'

import type { LoadLocalAgentsResult } from '../agents/load-agents'

const HELPER = (limit: number) => `
export const LIMIT = ${limit}
export const label = (n: number) => \`item-\${n}\`
`
const AGENT = `
import path from 'node:path'
import { LIMIT, label } from '../lib/helper'

const config = { prefix: 'cfg' }

export default {
  id: 'bundled-agent',
  displayName: 'Bundled',
  model: 'anthropic/claude-sonnet-4',
  handleSteps: function* () {
    for (let i = 0; i < LIMIT; i++)
      yield { toolName: 'x', input: { v: label(i), p: config.prefix, b: path.basename('/a/b') } }
  },
}
`

let root: string
let agentFile: string
let store: string
const writeHelper = (limit: number) =>
  writeFileSync(path.join(root, 'lib', 'helper.ts'), HELPER(limit))
const yielded = (ref: { sha256: string; exportName: string }) =>
  [...(resolveTrustedBundleHandleSteps(ref, store) as () => Iterable<any>)()]

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'trusted-bundle-sdk-'))
  mkdirSync(path.join(root, 'lib'))
  mkdirSync(path.join(root, '.agents'))
  agentFile = path.join(root, '.agents', 'agent.ts')
  store = defaultTrustedBundleStore(root)
  writeHelper(3)
  writeFileSync(agentFile, AGENT)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('buildTrustedBundle', () => {
  test('stores one module under the hash of its bytes with its imports inside', async () => {
    const built = await buildTrustedBundle({ entrypoint: agentFile, storeDir: store })
    expect(built.file).toBe(trustedBundleFile(store, built.ref.sha256))
    expect(bundleSha256(readFileSync(built.file))).toBe(built.ref.sha256)
    expect(built.inputs).toEqual(
      expect.arrayContaining(['agent.ts', '../lib/helper.ts']),
    )
    expect(yielded(built.ref)).toEqual([
      { toolName: 'x', input: { v: 'item-0', p: 'cfg', b: 'b' } },
      { toolName: 'x', input: { v: 'item-1', p: 'cfg', b: 'b' } },
      { toolName: 'x', input: { v: 'item-2', p: 'cfg', b: 'b' } },
    ])
  })

  test('is deterministic, and an edit to an imported file changes the reference', async () => {
    const first = await buildTrustedBundle({ entrypoint: agentFile, storeDir: store })
    const again = await buildTrustedBundle({ entrypoint: agentFile, storeDir: store })
    expect(again.ref).toEqual(first.ref)
    writeHelper(2)
    const changed = await buildTrustedBundle({ entrypoint: agentFile, storeDir: store })
    expect(changed.ref.sha256).not.toBe(first.ref.sha256)
    expect(yielded(changed.ref)).toHaveLength(2)
    // The earlier bundle is still addressable and still verifies.
    expect(yielded(first.ref)).toHaveLength(3)
  })

  test('reports a failed build as a typed error', async () => {
    writeFileSync(agentFile, "import './missing-module'\nexport default {}\n")
    await expect(
      buildTrustedBundle({ entrypoint: agentFile, storeDir: store }),
    ).rejects.toMatchObject({ code: 'bundle_load_failed' })
    await expect(
      buildTrustedBundle({ entrypoint: agentFile, storeDir: store, exportName: 'a.b' }),
    ).rejects.toMatchObject({ code: 'bundle_ref_invalid' })
  })
})

describe('loadLocalAgents trustedBundles opt-in', () => {
  test('is off by default', async () => {
    const agents = (await loadLocalAgents({
      agentsPath: path.join(root, '.agents'),
    })) as Record<string, any>
    expect(agents['bundled-agent'].trustedBundleRef).toBeUndefined()
  })

  test('attaches a verified reference that runs the same generator as the module', async () => {
    const agents = (await loadLocalAgents({
      agentsPath: path.join(root, '.agents'),
      trustedBundles: { projectRoot: root },
    })) as Record<string, any>
    const definition = agents['bundled-agent']
    expect(definition.trustedBundleRef).toMatchObject({ exportName: 'default' })
    expect(yielded(definition.trustedBundleRef)).toHaveLength(3)
    // The declared source stays what it was; the reference travels beside it.
    expect(typeof definition.handleSteps).toBe('string')

    const validated = validateSingleAgent({ template: definition })
    expect(validated.agentTemplate?.trustedBundleRef).toEqual(
      definition.trustedBundleRef,
    )
  })

  test('reports an agent that cannot be bundled instead of running it without imports', async () => {
    writeFileSync(
      agentFile,
      `export const id = 'named-only'\nexport const handleSteps = function* () { yield 1 }\n`,
    )
    const result = (await loadLocalAgents({
      agentsPath: path.join(root, '.agents'),
      trustedBundles: { projectRoot: root },
      validate: true,
    })) as LoadLocalAgentsResult
    expect(result.agents['named-only']).toBeUndefined()
    expect(result.validationErrors[0]?.message).toContain(
      'trusted bundles require a default export that declares handleSteps',
    )
  })
})
