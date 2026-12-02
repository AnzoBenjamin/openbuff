import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  mkdtempSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  MAX_TRUSTED_BUNDLE_BYTES,
  TrustedBundleError,
  bundleSha256,
  defaultTrustedBundleStore,
  isTrustedBundleRef,
  resolveTrustedBundleHandleSteps,
  trustedBundleFile,
} from '../trusted-bundle'

const GOOD = [
  'const PREFIX = "const"',
  'const label = (n) => `${PREFIX}-${n}`',
  'export default { handleSteps: function* () { yield label(1); yield label(2) } }',
  'export const notAnAgent = { handleSteps: () => [] }',
  'export const noSteps = { id: "x" }',
  '',
].join('\n')

let store: string
const put = (bytes: string, name = bundleSha256(bytes)) => {
  writeFileSync(trustedBundleFile(store, name), bytes)
  return name
}
const codeOf = (fn: () => unknown) => {
  try {
    fn()
  } catch (error) {
    return error instanceof TrustedBundleError ? error.code : String(error)
  }
  return undefined
}

beforeEach(() => {
  store = mkdtempSync(path.join(tmpdir(), 'trusted-bundle-'))
})
afterEach(() => rmSync(store, { recursive: true, force: true }))

describe('trusted bundle references', () => {
  test('accept exactly a sha256 and an identifier, nothing path-like', () => {
    const sha256 = 'a'.repeat(64)
    expect(isTrustedBundleRef({ sha256, exportName: 'default' })).toBe(true)
    for (const bad of [
      null,
      [],
      'x',
      { sha256, exportName: 'default', path: '/tmp/x.mjs' },
      { sha256 },
      { sha256: 'A'.repeat(64), exportName: 'default' },
      { sha256: '../../etc/passwd', exportName: 'default' },
      { sha256: sha256.slice(1), exportName: 'default' },
      { sha256, exportName: 'a.b' },
      { sha256, exportName: '' },
    ])
      expect(isTrustedBundleRef(bad)).toBe(false)
    expect(() => trustedBundleFile(store, '../x')).toThrow('bundle_ref_invalid')
  })

  test('the default store lives under the project, not beside agent sources', () => {
    expect(defaultTrustedBundleStore('/repo')).toBe(
      path.join('/repo', '.openbuff', 'trusted-bundles'),
    )
  })
})

describe('resolveTrustedBundleHandleSteps', () => {
  test('loads verified bytes and returns the bundled generator', () => {
    const sha256 = put(GOOD)
    const steps = resolveTrustedBundleHandleSteps(
      { sha256, exportName: 'default' },
      store,
    ) as () => Iterable<string>
    expect([...steps()]).toEqual(['const-1', 'const-2'])
  })

  test('refuses malformed references before touching the store', () => {
    expect(codeOf(() => resolveTrustedBundleHandleSteps({ sha256: 'x' }, store))).toBe(
      'bundle_ref_invalid',
    )
  })

  test('refuses a missing bundle and a missing store', () => {
    const sha256 = 'd'.repeat(64)
    const ref = { sha256, exportName: 'default' }
    expect(codeOf(() => resolveTrustedBundleHandleSteps(ref, store))).toBe(
      'bundle_missing',
    )
    expect(
      codeOf(() =>
        resolveTrustedBundleHandleSteps(ref, path.join(store, 'absent')),
      ),
    ).toBe('bundle_missing')
  })

  test('refuses bytes that do not hash to the reference', () => {
    const sha256 = put(GOOD)
    writeFileSync(trustedBundleFile(store, sha256), GOOD.replace('const', 'tampered'))
    expect(
      codeOf(() =>
        resolveTrustedBundleHandleSteps({ sha256, exportName: 'default' }, store),
      ),
    ).toBe('bundle_hash_mismatch')
    // A file that merely sits under another hash is equally refused.
    const other = put(GOOD, 'e'.repeat(64))
    expect(
      codeOf(() =>
        resolveTrustedBundleHandleSteps({ sha256: other, exportName: 'default' }, store),
      ),
    ).toBe('bundle_hash_mismatch')
  })

  test('refuses an oversize file without reading it', () => {
    const sha256 = 'f'.repeat(64)
    const file = trustedBundleFile(store, sha256)
    writeFileSync(file, '')
    truncateSync(file, MAX_TRUSTED_BUNDLE_BYTES + 1)
    expect(
      codeOf(() =>
        resolveTrustedBundleHandleSteps({ sha256, exportName: 'default' }, store),
      ),
    ).toBe('bundle_too_large')
  })

  test('refuses a bundle that does not load', () => {
    const broken = 'export default {{{\n'
    const sha256 = put(broken)
    expect(
      codeOf(() =>
        resolveTrustedBundleHandleSteps({ sha256, exportName: 'default' }, store),
      ),
    ).toBe('bundle_load_failed')
  })

  test('refuses an export that is not an agent with a generator handleSteps', () => {
    const sha256 = put(GOOD)
    for (const exportName of ['notAnAgent', 'noSteps', 'missing'])
      expect(
        codeOf(() => resolveTrustedBundleHandleSteps({ sha256, exportName }, store)),
      ).toBe('bundle_export_invalid')
  })
})
