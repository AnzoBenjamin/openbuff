import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// B35: a 3D preview is bound to the exact bytes that were hashed, and its
// receipt carries what Blender wrote. Runs the real SDK tool against a real
// Blender with one tiny generated asset; writes observations to argv[2].
const out = path.resolve(process.argv[2] ?? '')
assert(process.argv[2], 'A fresh evidence directory is required')
fs.mkdirSync(out, { recursive: false })
const write = (name: string, value: unknown) =>
  fs.writeFileSync(path.join(out, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })

const blender = spawnSync('blender', ['--version'], { encoding: 'utf8' })
if (blender.status !== 0) {
  write('result.json', { schemaVersion: 1, status: 'unavailable', reason: 'blender not installed' })
  process.exit(0)
}

const { render3dPreview } = await import('../../../sdk/src/tools/3d-assets')
const { createNodeFileSystem } = await import('../../../sdk/src/tools/node-filesystem')
const { executionFixture } = await import('../../../common/src/mcp/__tests__/execution-fixture')

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const triangleGlb = (): Buffer => {
  const bin = Buffer.alloc(36)
  ;[0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((v, i) => bin.writeFloatLE(v, i * 4))
  const json = Buffer.from(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'Triangle' }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
    bufferViews: [{ buffer: 0, byteLength: 36 }], buffers: [{ byteLength: 36 }],
  }))
  const jsonLength = Math.ceil(json.length / 4) * 4
  const glb = Buffer.alloc(12 + 8 + jsonLength + 8 + 36, 0x20)
  glb.write('glTF', 0, 'ascii'); glb.writeUInt32LE(2, 4); glb.writeUInt32LE(glb.length, 8)
  glb.writeUInt32LE(jsonLength, 12); glb.writeUInt32LE(0x4e4f534a, 16); json.copy(glb, 20)
  glb.writeUInt32LE(36, 20 + jsonLength); glb.writeUInt32LE(0x004e4942, 24 + jsonLength)
  bin.copy(glb, 28 + jsonLength)
  return glb
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-3d-basis-'))
const execution = executionFixture()
const context = () => ({ ...execution.context(), projectRoot: root, allowedPaths: [root] })
const body = (parts: Array<{ type: string; value?: unknown }>) =>
  parts.find((part) => part.type === 'json')!.value as Record<string, any>
const params = (name: string, fileSystem = createNodeFileSystem()) => ({
  path: name, views: ['perspective'] as ['perspective'], mode: 'clay' as const,
  width: 96, height: 64, cwd: root, fs: fileSystem, execution: context(),
})

try {
  // 1. Staged replace barrier: the live file is replaced after the verified
  // copy exists. The render must use, and the receipt must name, the original.
  const original = triangleGlb()
  fs.writeFileSync(path.join(root, 'a.glb'), original)
  const base = createNodeFileSystem()
  let replaced = false
  const hooked = new Proxy(base, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver)
      if (key !== 'writeFile') return value
      return async (file: string, ...rest: unknown[]) => {
        const result = await (value as Function).call(target, file, ...rest)
        if (!replaced && /source-[0-9a-f]{12}\.glb$/.test(String(file))) {
          replaced = true
          fs.writeFileSync(path.join(root, 'a.glb'), 'replaced by an editor')
        }
        return result
      }
    },
  })
  const staged = body(await render3dPreview(params('a.glb', hooked)) as never)
  assert(replaced, 'the barrier did not fire')
  assert.equal(staged.error, undefined)
  const receipt = staged.receipts[0]
  assert.equal(receipt.sourceHash, sha(original))
  const png = fs.readFileSync(path.join(root, receipt.path))
  const decoded = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
  assert.deepEqual(receipt.dimensions, decoded)
  assert.deepEqual(decoded, { width: 96, height: 64 })
  write('staged-replace.json', { receiptSourceHash: receipt.sourceHash, originalHash: sha(original), decoded, pngSha256: sha(png) })

  // 2. A stale expected basis is refused before any artifact exists.
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-3d-basis-stale-'))
  fs.writeFileSync(path.join(fresh, 'a.glb'), original)
  const stale = body(await render3dPreview({
    ...params('a.glb'), cwd: fresh, execution: { ...execution.context(), projectRoot: fresh, allowedPaths: [fresh] },
    expectedSourceHash: '0'.repeat(64),
  }) as never)
  assert.match(String(stale.error), /Stale preview basis/)
  assert.equal(fs.existsSync(path.join(fresh, '.openbuff')), false)
  fs.rmSync(fresh, { recursive: true, force: true })
  write('stale-basis.json', { error: stale.error })

  write('result.json', { schemaVersion: 1, status: 'pass', blender: blender.stdout.split('\n')[0], bun: Bun.version })
} finally {
  execution.close()
  fs.rmSync(root, { recursive: true, force: true })
}
