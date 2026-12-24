import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { prepareQualifiedCargoRecipe, preparedCargoContext } from '../cargo-recipe'
import type { QualifiedNativeExecutionHost } from '../qualified-types'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })

describe('Cargo compiler preparation fail-closed entry', () => {
  test('copied host labels cannot run metadata or create a prepared recipe', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'cargo-preflight-')))
    roots.push(root)
    const project = path.join(root, 'project')
    const scratch = path.join(root, 'scratch')
    fs.mkdirSync(project)
    fs.mkdirSync(scratch, { mode: 0o700 })
    fs.writeFileSync(path.join(project, 'Cargo.toml'), '[package]\nname="untrusted"\nversion="0.1.0"\n')
    const result = await prepareQualifiedCargoRecipe({
      projectRoot: project, scratchRoot: scratch,
      host: { kind: 'verified-native-sandbox', backend: 'native-exec' } as QualifiedNativeExecutionHost,
      cargo: '/nonexistent/cargo', cargoSha256: 'a'.repeat(64), rustc: '/nonexistent/rustc', rustcSha256: 'b'.repeat(64),
      sysroot: root, hostTriple: 'x86_64-unknown-linux-gnu', runtimeFiles: [], editablePaths: ['src/lib.rs'], timeoutMs: 1000,
    })
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('not registered') })
    expect(fs.readdirSync(scratch)).toEqual([])
  })

  test('JSON recipe descriptions carry no private preparation authority', () => {
    expect(preparedCargoContext(JSON.parse('{"adapterId":"rust-cargo-compiler"}'))).toBeUndefined()
  })
})
