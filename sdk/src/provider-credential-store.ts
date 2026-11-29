import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { getConfigDir } from './credentials'

const refPattern = /^obcred_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const maxSecretBytes = 8192
const maxRecordBytes = maxSecretBytes * 2 + 4096
const sharedFileBits = 0o077

function privateStoreError(): Error {
  return new Error('Provider credential storage requires owner-private regular files and directories. Use an environment key reference instead, or repair the storage permissions.')
}

export type ProviderCredentialBinding = {
  providerId: string
  baseURL: string
}

type CredentialLocation = ProviderCredentialBinding & {
  secretRef: string
  /** `null` explicitly disables disk credentials on a captured SDK host. */
  configDir?: string | null
}

export function isProviderCredentialRef(ref: unknown): ref is string {
  return typeof ref === 'string' && refPattern.test(ref)
}

function checkedProviderId(id: string): string {
  if (typeof id !== 'string' || !id || id.length > 256 || /[\u0000-\u0020\u007f/]/.test(id))
    throw new Error('Invalid provider ID for credential binding.')
  return id
}

function normalizeAudience(baseURL: string): string {
  let endpoint: URL | undefined
  try {
    if (baseURL.length <= 2048 && !/[\u0000-\u0020\u007f\\]/.test(baseURL)) endpoint = new URL(baseURL)
  } catch { /* The error below never includes the supplied URL. */ }
  if (!endpoint || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || /[?#]/.test(baseURL))
    throw new Error('Stored credentials require a plain HTTPS endpoint without user info, query, or fragment.')
  return endpoint.origin + endpoint.pathname.replace(/\/+$/, '')
}

function isValidSecret(secret: unknown): secret is string {
  return typeof secret === 'string' && secret.length <= maxSecretBytes && /^[\x21-\x7e]+$/.test(secret)
}

function checkPosixStorage(): void {
  if (process.platform === 'win32' || typeof process.geteuid !== 'function' ||
      !fs.constants.O_NOFOLLOW || !fs.constants.O_DIRECTORY)
    throw new Error('Local provider credential storage is unavailable on this platform. Use an environment key reference instead.')
}

function ownerDirectory(directory: string, pair: { create: boolean; mask: number }): string | undefined {
  try {
    if (pair.create) fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    const stat = fs.lstatSync(directory)
    if (!stat.isDirectory() || stat.uid !== process.geteuid!() || (stat.mode & pair.mask) !== 0)
      throw privateStoreError()
    return fs.realpathSync(directory)
  } catch (error) {
    if (!pair.create && (error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
    throw privateStoreError()
  }
}

function locateStore(configDir: string | undefined, create: boolean): string | undefined {
  // A 0755 user config dir is common; only the dedicated vault can read its entries.
  const root = ownerDirectory(path.resolve(configDir ?? getConfigDir()), { create, mask: 0o022 })
  if (root === undefined) return undefined
  return ownerDirectory(path.join(root, 'provider-credentials'), { create, mask: sharedFileBits })
}

function credentialPath(directory: string, secretRef: string): string {
  // `credentials` + a structured-data extension already matches Openbuff's
  // mandatory sensitive-file policy for read/discovery tools.
  return path.join(directory, `${secretRef}.credentials.json`)
}

function fsyncDirectory(directory: string): void {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}

/** Store a new immutable key reference. This never edits a project config. */
export function saveProviderCredential(params: ProviderCredentialBinding & {
  secret: string
  configDir?: string
}): string {
  checkPosixStorage()
  const provider = checkedProviderId(params.providerId)
  const audience = normalizeAudience(params.baseURL)
  if (!isValidSecret(params.secret))
    throw new Error(`Provider API keys must be non-empty printable ASCII (up to ${maxSecretBytes} characters), without whitespace.`)
  const directory = locateStore(params.configDir, true)
  if (!directory) throw privateStoreError()
  const secretRef = `obcred_${randomUUID()}`
  const file = credentialPath(directory, secretRef)
  let created = false
  try {
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)
    created = true
    try {
      fs.writeFileSync(fd, JSON.stringify({ version: 1, provider, audience, secret: params.secret }), 'utf8')
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    fsyncDirectory(directory)
    fsyncDirectory(path.dirname(directory))
    return secretRef
  } catch {
    if (created) try { fs.unlinkSync(file) } catch { /* Ref was never issued. */ }
    throw privateStoreError()
  }
}

function readBinding(params: CredentialLocation): { file: string; secret: string } | undefined {
  if (params.configDir === null || !isProviderCredentialRef(params.secretRef)) return undefined
  checkPosixStorage()
  const provider = checkedProviderId(params.providerId)
  const audience = normalizeAudience(params.baseURL)
  const directory = locateStore(params.configDir, false)
  if (!directory) return undefined
  const file = credentialPath(directory, params.secretRef)
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid!() ||
          (stat.mode & sharedFileBits) !== 0 || stat.size > maxRecordBytes)
        throw privateStoreError()
      const bytes = Buffer.allocUnsafe(stat.size + 1)
      try {
        const length = fs.readSync(fd, bytes, 0, bytes.length, 0)
        const after = fs.fstatSync(fd)
        if (length !== stat.size || stat.size !== after.size || stat.ctimeMs !== after.ctimeMs)
          throw privateStoreError()
        const record = JSON.parse(bytes.toString('utf8', 0, length)) as {
          version?: unknown
          provider?: unknown
          audience?: unknown
          secret?: unknown
        }
        if (record?.version !== 1 || !isValidSecret(record.secret)) throw privateStoreError()
        if (record.provider !== provider || record.audience !== audience) return undefined
        return { file, secret: record.secret }
      } finally { bytes.fill(0) }
    } finally { fs.closeSync(fd) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
    // Raw JSON parse errors and platform error text may contain key material.
    throw privateStoreError()
  }
}

/** Internal, lazy acquisition for one authorized provider/account only. */
export function readProviderCredential(params: CredentialLocation): string | undefined {
  return readBinding(params)?.secret
}

/** Remove a selected (or uncommitted) reference, only if its binding matches. */
export function removeProviderCredential(params: CredentialLocation): boolean {
  const record = readBinding(params)
  if (!record) return false
  try {
    fs.unlinkSync(record.file)
    fsyncDirectory(path.dirname(record.file))
    return true
  } catch { throw privateStoreError() }
}
