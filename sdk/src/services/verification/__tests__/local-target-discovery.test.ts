import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { discoverLocalVerificationTarget } from '../local-target-discovery'

const linuxTest = test.skipIf(process.platform !== 'linux')

linuxTest('chooses the nested owner from bounded metadata without executing scripts', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ob-discovery-'))
  try {
    mkdirSync(path.join(root, 'packages', 'app', 'src'), { recursive: true })
    writeFileSync(path.join(root, 'Cargo.toml'), '[workspace]\n')
    writeFileSync(path.join(root, 'packages/app/Cargo.toml'), '[package]\nname = "demo"\n')
    writeFileSync(path.join(root, 'packages/app/package.json'), '{"scripts":{"build":"not-to-be-executed"}}')
    writeFileSync(path.join(root, 'Cargo.lock'), '# fixture\n')
    writeFileSync(path.join(root, 'packages/app/src/lib.rs'), 'pub fn fixture() {}')
    const result = await discoverLocalVerificationTarget({ projectRoot: root, targetPath: 'packages/app/src/lib.rs', operation: 'build' })
    expect(result).toMatchObject({ ok: true, report: {
      status: 'selected', root: 'packages/app', manifest: 'packages/app/Cargo.toml',
      descriptor: { id: 'editor.rust' }, lockfiles: ['Cargo.lock'], coverage: { status: 'discovery-only' },
    } })
    const missing = await discoverLocalVerificationTarget({ projectRoot: root, targetPath: 'missing.rs', operation: 'build' })
    expect(missing).toMatchObject({ ok: false, status: 'unavailable' })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

linuxTest('refuses symlinked metadata and sensitive or escaping targets', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'ob-discovery-scope-'))
  try {
    const root = path.join(base, 'repo')
    mkdirSync(root)
    writeFileSync(path.join(base, 'outside.toml'), '# outside fixture')
    writeFileSync(path.join(root, 'lib.rs'), 'pub fn fixture() {}')
    symlinkSync(path.join(base, 'outside.toml'), path.join(root, 'Cargo.toml'))
    for (const targetPath of ['lib.rs', '../outside.toml', '.env', 'src/\u202Ers']) {
      const result = await discoverLocalVerificationTarget({ projectRoot: root, targetPath, operation: 'build' })
      expect(result).toMatchObject({ ok: false, status: 'invalid' })
      expect(JSON.stringify(result)).not.toContain(base)
    }
  } finally { rmSync(base, { recursive: true, force: true }) }
})
