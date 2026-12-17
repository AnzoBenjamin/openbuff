import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'

const [mode, project] = process.argv.slice(2)
assert(['esm', 'cjs'].includes(mode) && path.isAbsolute(project), 'Expected esm|cjs and an absolute disposable project path')
for (const key of ['OPENBUFF_INTELLIGENCE_BINARY', 'OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE', 'OPENBUFF_REPOSITORY_AUTHORITY_SOCKET', 'NODE_PATH']) {
  assert(!process.env[key], `Installed native smoke must not use ${key}`)
}
const require = createRequire(import.meta.url)
const packagePath = require.resolve('@openbuff/sdk/package.json')
const packageRoot = path.dirname(await realpath(packagePath))
const dist = path.join(packageRoot, 'dist')
const targets = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'win32-x64']
const manifestName = 'repository-intelligence-manifest.json'
const fileName = target => target === 'win32-x64' ? 'openbuff-intelligence.exe' : 'openbuff-intelligence'
const stat = file => lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error })
function verifyMachine(bytes, target) {
  const [platform, arch] = target.split('-')
  if (platform === 'linux') {
    assert(bytes.length >= 64 && bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) && bytes[4] === 2 && bytes[5] === 1)
    assert.equal(bytes.readUInt16LE(18), arch === 'x64' ? 62 : 183, `ELF machine ${target}`)
  } else if (platform === 'darwin') {
    assert(bytes.length >= 32 && bytes.readUInt32LE(0) === 0xfeedfacf)
    assert.equal(bytes.readUInt32LE(4), arch === 'x64' ? 0x01000007 : 0x0100000c, `Mach-O machine ${target}`)
  } else {
    assert(bytes.length >= 64 && bytes.readUInt16LE(0) === 0x5a4d)
    const offset = bytes.readUInt32LE(0x3c)
    assert(offset >= 64 && offset <= bytes.length - 26 && bytes.readUInt32LE(offset) === 0x00004550)
    assert.equal(bytes.readUInt16LE(offset + 4), 0x8664, `PE machine ${target}`)
    assert.equal(bytes.readUInt16LE(offset + 24), 0x020b)
  }
}
async function verifyTarget(directory, target) {
  const directoryStat = await lstat(directory)
  assert(directoryStat.isDirectory() && !directoryStat.isSymbolicLink())
  const manifestPath = path.join(directory, manifestName)
  const info = await lstat(manifestPath)
  assert(info.isFile() && !info.isSymbolicLink())
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const [platform, arch] = target.split('-')
  assert.equal(manifest.platform, platform)
  assert.equal(manifest.arch, arch)
  assert.equal(manifest.backend, 'rust-sqlite')
  assert.equal(manifest.protocolVersion, 2)
  assert.equal(manifest.file, fileName(target))
  const executable = path.join(directory, fileName(target))
  const metadata = await lstat(executable)
  assert(metadata.isFile() && !metadata.isSymbolicLink())
  if (process.platform !== 'win32' && platform !== 'win32') assert(metadata.mode & 0o111)
  const bytes = await readFile(executable)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), manifest.sha256)
  verifyMachine(bytes, target)
  return executable
}
const nativeRoot = path.join(dist, 'native')
const production = process.argv.includes('--production')
let executable
if (await stat(nativeRoot)) {
  assert((await lstat(nativeRoot)).isDirectory() && !(await lstat(nativeRoot)).isSymbolicLink())
  assert.deepEqual((await readdir(nativeRoot)).sort(), [...targets].sort(), 'Production SDK must ship all five native targets')
  for (const file of [manifestName, 'openbuff-intelligence', 'openbuff-intelligence.exe']) {
    assert(!(await stat(path.join(dist, file))), 'Production SDK must not contain host-only root native assets')
  }
  for (const target of targets) {
    const directory = path.join(nativeRoot, target)
    assert.deepEqual((await readdir(directory)).sort(), [manifestName, fileName(target)].sort())
    const verified = await verifyTarget(directory, target)
    if (target === `${process.platform}-${process.arch}`) executable = verified
  }
} else {
  assert(!production, 'Production installed smoke requires all five native targets')
  executable = await verifyTarget(dist, `${process.platform}-${process.arch}`)
}
assert(executable, 'No supported native target for this host')
const sdk = mode === 'cjs' ? require('@openbuff/sdk') : await import('@openbuff/sdk')
await mkdir(project)
const file = path.join(project, 'invoice.ts')
await writeFile(file, 'export function invoiceBefore() { return 1 }\n')
const source = sdk.createSourceIndex({ root: project, config: { enabled: true } })
try {
  assert(await source.reconcile(), 'Default installed SDK source failed to reconcile')
  const first = await source.query('invoiceBefore')
  assert(first.results.some(row => row.path === 'invoice.ts' && row.symbols?.includes('invoiceBefore')), 'Installed query missed the initial symbol')
  assert.equal((await source.status()).backend, 'rust-sqlite', 'Default installed SDK did not adopt its bundled native sidecar')
  await writeFile(file, 'export function invoiceAfter() { return 2 }\n')
  await source.changed({ changedPaths: ['invoice.ts'], complete: true })
  const edited = await source.query('invoiceAfter')
  assert(edited.results.some(row => row.symbols?.includes('invoiceAfter')), 'Installed query missed the edited symbol')
  assert(!(await source.query('invoiceBefore')).results.some(row => row.symbols?.includes('invoiceBefore')), 'Installed query retained the old symbol')
  await rm(file)
  await source.changed({ changedPaths: ['invoice.ts'], complete: true })
  assert(!(await source.query('invoiceAfter')).results.some(row => row.path === 'invoice.ts'), 'Installed query retained a deleted file')
  console.log(JSON.stringify({ smoke: 'installed native repository intelligence ok', mode, backend: 'rust-sqlite', platform: process.platform, arch: process.arch,
    nativeTargets: production ? targets : [`${process.platform}-${process.arch}`], executable, query: true, edit: true, delete: true }))
} finally {
  try { await (await source.nativeClient()).shutdown() } finally { await source.close() }
  await rm(project, { recursive: true, force: true })
}
