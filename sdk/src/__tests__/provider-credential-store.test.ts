import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { isMandatorySensitiveReadPath } from '@codebuff/common/util/sensitive-paths'

import {
  readProviderCredential,
  removeProviderCredential,
  saveProviderCredential,
} from '../provider-credential-store'

const directories: string[] = []
const ownerTest = process.platform === 'win32' ? test.skip : test
const secret = 'synthetic-private-provider-key'
const baseURL = 'https://provider.example/v1'

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-provider-creds-'))
  directories.push(root)
  return {
    root,
    configDir: path.join(root, 'openbuff'),
    providerId: 'primary',
    baseURL,
  }
}

afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true })
})

describe('owner-local provider credentials', () => {
  ownerTest('stores a sensitive owner-only file and binds its ref to provider and endpoint', () => {
    const params = fixture()
    const secretRef = saveProviderCredential({ ...params, secret })
    expect(secretRef).not.toContain(secret)
    const directory = path.join(params.configDir, 'provider-credentials')
    const name = fs.readdirSync(directory)[0]!
    expect(isMandatorySensitiveReadPath(path.join(directory, name))).toBe(true)
    expect(fs.statSync(directory).mode & 0o777).toBe(0o700)
    expect(fs.statSync(path.join(directory, name)).mode & 0o777).toBe(0o600)
    expect(readProviderCredential({ ...params, secretRef })).toBe(secret)
    expect(readProviderCredential({ ...params, baseURL: `${baseURL}/`, secretRef })).toBe(secret)
    expect(readProviderCredential({ ...params, baseURL: 'https://provider.example/v2', secretRef })).toBeUndefined()
    expect(readProviderCredential({ ...params, baseURL: 'https://other.example/v1', secretRef })).toBeUndefined()
    expect(readProviderCredential({ ...params, providerId: 'backup', secretRef })).toBeUndefined()
    expect(readProviderCredential({ ...params, configDir: null, secretRef })).toBeUndefined()
    expect(removeProviderCredential({ ...params, providerId: 'backup', secretRef })).toBe(false)
    expect(removeProviderCredential({ ...params, secretRef })).toBe(true)
    expect(readProviderCredential({ ...params, secretRef })).toBeUndefined()
  })

  ownerTest('rejects unsafe endpoints and control bytes without including the key in errors', () => {
    const params = fixture()
    for (const url of [
      'http://localhost:1234/v1',
      'https://user:password@provider.example/v1',
      'https://provider.example/v1?key=private',
      'https://provider.example/v1#not-an-endpoint',
    ]) expect(() => saveProviderCredential({ ...params, baseURL: url, secret })).toThrow(/HTTPS endpoint/)
    expect(() => saveProviderCredential({ ...params, secret: `${secret}\r\nx:` })).toThrow(/printable ASCII/)
    expect(fs.existsSync(params.configDir)).toBe(false)
  })

  ownerTest('does not follow vault directory or credential symlinks, shared modes, or hard links', () => {
    const params = fixture()
    fs.mkdirSync(params.configDir, { mode: 0o700 })
    const directory = path.join(params.configDir, 'provider-credentials')
    fs.symlinkSync(params.root, directory, 'dir')
    expect(() => saveProviderCredential({ ...params, secret })).toThrow(/owner-private/)
    fs.unlinkSync(directory)
    const secretRef = saveProviderCredential({ ...params, secret })
    const file = path.join(directory, fs.readdirSync(directory)[0]!)
    const moved = path.join(params.root, 'moved.json')
    fs.linkSync(file, moved)
    expect(() => readProviderCredential({ ...params, secretRef })).toThrow(/owner-private/)
    fs.unlinkSync(moved)
    fs.chmodSync(file, 0o640)
    expect(() => readProviderCredential({ ...params, secretRef })).toThrow(/owner-private/)
    fs.chmodSync(file, 0o600)
    fs.renameSync(file, moved)
    fs.symlinkSync(moved, file)
    expect(() => readProviderCredential({ ...params, secretRef })).toThrow(/owner-private/)
    expect(readProviderCredential({ ...params, secretRef: '../moved.json' })).toBeUndefined()
  })
})
