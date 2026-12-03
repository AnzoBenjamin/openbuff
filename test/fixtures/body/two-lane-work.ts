import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'

const args = process.argv.slice(2)
const option = (key: string) => {
  const index = args.indexOf(key)
  assert(index >= 0 && args[index + 1], `Missing ${key}`)
  return path.resolve(args[index + 1]!)
}
assert.equal(args.length, 6, 'Usage: --manifest --native-binary --evidence-dir')
const manifest = option('--manifest')
const binary = await realpath(option('--native-binary'))
const evidenceDir = option('--evidence-dir')
const digest = (contents: string | Uint8Array) => createHash('sha256').update(contents).digest('hex')
const manifestBytes = await readFile(manifest)
const selected = JSON.parse(manifestBytes.toString())
const bun = await realpath(process.execPath)
assert.equal(Bun.version, selected.tools.bun.expectedVersion)
assert.equal(digest(await readFile(bun)), selected.tools.bun.expectedSha256ByHost[`${process.platform}-${process.arch}`])
await mkdir(evidenceDir, { mode: 0o700 })
const started = performance.now()
const run = Bun.spawn([bun, '--no-env-file', '--no-install', 'test',
  'sdk/src/__tests__/worktree-allocation-authority.test.ts', '--test-name-pattern', 'two live managed writers'], {
  cwd: path.resolve(import.meta.dir, '../../..'),
  env: { ...process.env, OPENBUFF_TEST_AUTHORITY_BINARY: binary },
  stdout: 'pipe', stderr: 'pipe',
})
const [out, error, exit] = await Promise.all([
  new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited,
])
await writeFile(path.join(evidenceDir, 'tests.log'), out + error, { mode: 0o600 })
assert.equal(exit, 0, `See ${evidenceDir}/tests.log`)
assert.match(out + error, /1 pass/)
await writeFile(path.join(evidenceDir, 'receipt.json'), JSON.stringify({
  milestone: 'B34', accepted: false, nativeBinarySha256: digest(await readFile(binary)),
  manifestSha256: digest(manifestBytes), testLogSha256: digest(out + error),
  durationMs: performance.now() - started,
}, null, 2), { mode: 0o600 })
console.log(JSON.stringify({ ok: true, milestone: 'B34', evidenceDir }))
