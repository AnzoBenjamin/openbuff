import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { verifyNativeExecutableTarget } from '../../packages/indexer/src/native-artifact'

export const releasePlatforms = [
  'linux-x64',
  'linux-arm64',
  'darwin-x64',
  'darwin-arm64',
  'win32-x64',
] as const
export type ReleaseProduct = 'cli' | 'sdk'
export const sha256 = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex')
export function releaseTargets(product: ReleaseProduct): string[] {
  return [
    ...releasePlatforms,
    ...(product === 'cli' ? ['darwin-x64-legacy', 'darwin-arm64-legacy'] : []),
  ]
}
export function nativeLayout(product: ReleaseProduct, target: string) {
  assert(releaseTargets(product).includes(target), 'Unexpected release target')
  const [platform, arch] = target.split('-')
  const file =
    platform === 'win32' ? 'openbuff-intelligence.exe' : 'openbuff-intelligence'
  const prefix = product === 'sdk' ? `package/dist/native/${target}/` : ''
  return {
    platform: platform!,
    arch: arch!,
    file,
    prefix,
    archive: product === 'sdk' ? 'candidate.tgz' : `openbuff-${target}.tar.gz`,
    member: prefix + file,
    manifest: prefix + 'repository-intelligence-manifest.json',
  }
}

/** Descriptor reads refuse symlinks, devices, aliases and files changing mid-read. */
export function readReleaseFile(file: string, limit = 256 * 1024 * 1024) {
  assert(
    fs.lstatSync(file).isFile(),
    `Expected a regular release file: ${file}`,
  )
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  )
  try {
    const before = fs.fstatSync(fd, { bigint: true })
    assert(
      before.isFile() &&
        before.nlink === 1n &&
        before.size > 0n &&
        before.size <= BigInt(limit),
      'Invalid or oversized release file',
    )
    const bytes = fs.readFileSync(fd)
    const after = fs.fstatSync(fd, { bigint: true })
    assert(
      before.size === BigInt(bytes.length) &&
        before.size === after.size &&
        before.mtimeNs === after.mtimeNs &&
        before.ctimeNs === after.ctimeNs,
      'Release file changed during verification',
    )
    return bytes
  } finally {
    fs.closeSync(fd)
  }
}

function safeMember(member: string) {
  assert(
    /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(member) &&
      member
        .split('/')
        .every((part) => part !== '.' && part !== '..' && part !== ''),
    'Unsafe archive member',
  )
}
export function tarMembers(archive: string) {
  return execFileSync('tar', ['-tzf', path.basename(archive)], {
    cwd: path.dirname(archive),
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    timeout: 30_000,
  })
    .split(/\r?\n/)
    .filter(Boolean)
}
/** Read a single regular member to memory, never extract untrusted archive paths. */
export function readTarMember(
  archive: string,
  member: string,
  maxBuffer = 64 * 1024 * 1024,
) {
  safeMember(member)
  assert(
    tarMembers(archive).filter((name) => name === member).length === 1,
    `Missing or duplicate archive member: ${member}`,
  )
  const listing = execFileSync(
    'tar',
    ['-tvzf', path.basename(archive), member],
    {
      cwd: path.dirname(archive),
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
      timeout: 30_000,
    },
  )
  assert(
    listing.startsWith('-') && listing.trim().split(/\r?\n/).length === 1,
    `Expected a regular archive member: ${member}`,
  )
  return execFileSync('tar', ['-xOzf', path.basename(archive), member], {
    cwd: path.dirname(archive),
    maxBuffer,
    timeout: 30_000,
  })
}
export function inspectReleaseNative(
  archive: string,
  product: ReleaseProduct,
  target: string,
) {
  const layout = nativeLayout(product, target)
  const bytes = readTarMember(archive, layout.member)
  const nativeSha256 = sha256(bytes)
  verifyNativeExecutableTarget(bytes, layout.platform, layout.arch)
  const manifest = JSON.parse(
    readTarMember(archive, layout.manifest, 4096).toString('utf8'),
  )
  assert(
    manifest.protocolVersion === 2 &&
      manifest.backend === 'rust-sqlite' &&
      manifest.platform === layout.platform &&
      manifest.arch === layout.arch &&
      manifest.file === layout.file &&
      manifest.sha256 === nativeSha256,
    `Packaged native manifest mismatch: ${target}`,
  )
  return { layout, bytes, nativeSha256 }
}
export function verifyPlatformBindings(
  bundles: Array<{
    kind: string
    platform: string
    arch: string
    payload: Record<string, unknown>
  }>,
  product: ReleaseProduct,
  artifacts: Map<string, { snapshot: string; sha256: string }>,
) {
  assert(
    bundles.filter((bundle) => bundle.kind === 'contracts').length ===
      releaseTargets(product).length,
    'Unexpected number of candidate platform contracts receipts',
  )
  for (const target of releaseTargets(product)) {
    const layout = nativeLayout(product, target)
    const artifact = artifacts.get(layout.archive)
    assert(artifact, `Missing platform archive: ${target}`)
    const native = inspectReleaseNative(artifact.snapshot, product, target)
    const receipts = bundles.filter(
      (bundle) =>
        bundle.kind === 'contracts' &&
        (bundle.payload.releaseCandidate as { target?: string } | undefined)
          ?.target === target,
    )
    assert(
      receipts.length === 1,
      `Expected one actual candidate contracts receipt: ${target}`,
    )
    const receipt = receipts[0]!
    const binding = receipt.payload.releaseCandidate as Record<string, unknown>
    assert(
      receipt.platform === layout.platform &&
        receipt.arch === layout.arch &&
        binding.product === product &&
        binding.archive === layout.archive &&
        binding.archiveSha256 === artifact.sha256 &&
        (product !== 'cli' ||
          binding.consumerSmoke === 'packaged-cli-native-passed') &&
        receipt.payload.nativeBinarySha256 === native.nativeSha256,
      `Platform contracts do not bind the shipped candidate: ${target}`,
    )
  }
}

export function stageCandidateParsers(
  archive: string,
  product: ReleaseProduct,
  output: string,
) {
  fs.mkdirSync(output, { recursive: true, mode: 0o700 })
  const prefix = product === 'sdk' ? 'package/dist/wasm/' : ''
  const names = tarMembers(archive).filter(
    (member) =>
      member.startsWith(prefix) &&
      /^[a-zA-Z0-9._-]+\.wasm$/.test(member.slice(prefix.length)),
  )
  assert(names.length > 0, 'Candidate is missing packaged parser assets')
  for (const member of names)
    fs.writeFileSync(
      path.join(output, path.basename(member)),
      readTarMember(archive, member),
      { mode: 0o600, flag: 'wx' },
    )
}
