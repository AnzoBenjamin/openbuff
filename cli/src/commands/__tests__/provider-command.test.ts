import { afterEach, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { runProviderCommand } from '../provider-command'

const directories: string[] = []
function fixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-provider-cli-'))
  directories.push(tmp)
  const cwd = path.join(tmp, 'project')
  const globals = path.join(tmp, 'user')
  fs.mkdirSync(cwd)
  const output: string[] = []
  const env: NodeJS.ProcessEnv = { OPENBUFF_CONFIG_DIR: globals }
  const deps = { env, write: (line: string) => output.push(line) }
  return { tmp, cwd, globals, output, deps, env }
}
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

const provider = { type: 'openai-compatible', baseURL: 'https://gateway.fixture.invalid/v1', models: ['model'] }

test('read-only doctor reports a usable named backup without returning keys', async () => {
  const f = fixture()
  f.env.SECONDARY_KEY = 'synthetic-key-never-output'
  fs.mkdirSync(f.globals)
  fs.writeFileSync(path.join(f.globals, 'openbuff.json'), JSON.stringify({
    providers: {
      primary: { ...provider, apiKeyEnv: 'ABSENT_KEY' },
      secondary: { ...provider, accounts: { work: { apiKeyEnv: 'SECONDARY_KEY' } } },
    },
    routes: { coding: { candidates: [
      { provider: 'primary', model: 'model' },
      { provider: 'secondary', model: 'model', account: 'work' },
    ] } },
    defaultModel: 'route:coding',
  }))
  expect(await runProviderCommand({ action: 'doctor', cwd: f.cwd, json: true }, f.deps)).toBe(0)
  const out = f.output.join('\n')
  expect(out).not.toContain(f.env.SECONDARY_KEY!)
  const result = JSON.parse(out)
  expect(result).toMatchObject({ model: 'route:coding', ready: true, candidates: [
    { provider: 'primary', state: 'missing-credential' },
    { provider: 'secondary', account: 'work', state: 'ready' },
  ] })
  expect(fs.readdirSync(f.cwd)).toEqual([])
})

test('headless add honors the selected explicit file and preserves policy', async () => {
  const f = fixture()
  const pinned = path.join(f.tmp, 'chosen.json')
  f.env.OPENBUFF_PROVIDER_CONFIG = pinned
  fs.writeFileSync(pinned, JSON.stringify({ sandbox: { mode: 'project' }, approvalMode: 'strict', providers: {} }))
  const args = { action: 'add', preset: 'openai', setDefault: false, cwd: f.cwd, json: true, replace: false, dryRun: false } as const
  expect(await runProviderCommand({ ...args, scope: 'global' }, f.deps)).toBe(1)
  expect(await runProviderCommand({ ...args, scope: 'explicit' }, f.deps)).toBe(0)
  expect(fs.readdirSync(f.cwd)).toEqual([])
  const result = JSON.parse(fs.readFileSync(pinned, 'utf8'))
  expect(result).toMatchObject({ sandbox: { mode: 'project' }, approvalMode: 'strict', providers: { openai: { type: 'openai-compatible' } } })
  expect(result.defaultModel).toBeUndefined()
})

test('a piped account key is never read for a preview or written to JSON config', async () => {
  const f = fixture()
  if (process.platform === 'win32') return
  fs.mkdirSync(f.globals)
  const config = path.join(f.globals, 'openbuff.json')
  fs.writeFileSync(config, JSON.stringify({ providers: { gateway: provider } }))
  let keyReads = 0
  const syntheticKey = 'private-stdin-provider-key'
  const deps = { ...f.deps, readKey: async () => { keyReads++; return syntheticKey } }
  const args = { action: 'account', cwd: f.cwd, json: true, scope: 'global', replace: false, providerId: 'gateway', accountId: 'work', keyStdin: true } as const
  expect(await runProviderCommand({ ...args, dryRun: true }, deps)).toBe(0)
  expect(keyReads).toBe(0)
  expect(await runProviderCommand({ ...args, dryRun: false }, deps)).toBe(0)
  expect(keyReads).toBe(1)
  const written = fs.readFileSync(config, 'utf8')
  expect(written).not.toContain(syntheticKey)
  expect(f.output.join('\n')).not.toContain(syntheticKey)
  expect(JSON.parse(written).providers.gateway.accounts.work.secretRef).toMatch(/^obcred_/)
})
