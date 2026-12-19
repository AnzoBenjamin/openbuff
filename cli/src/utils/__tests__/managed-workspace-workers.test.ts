import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { getCurrentChatId, getProjectRoot, setCurrentChatId, setProjectRoot } from '../../project-files'
import * as client from '../codebuff-client'
import { captureManagedWorkspaceWorkerAccess } from '../managed-workspace-workers'

const linuxTest = test.skipIf(process.platform !== 'linux')

linuxTest('managed worker reads require an authenticated exact Lead and remain cold', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ob-managed-reader-')))
  const cwd = join(root, 'worktree')
  const profile = join(root, 'profile')
  mkdirSync(cwd)
  mkdirSync(profile, { mode: 0o700 })
  const previousConfig = process.env.OPENBUFF_CONFIG_DIR
  const previousRoot = (() => { try { return getProjectRoot() } catch { return undefined } })()
  const previousChat = (() => { try { return getCurrentChatId() } catch { return undefined } })()
  const previousTarget = client.getAttachTarget()
  process.env.OPENBUFF_CONFIG_DIR = profile
  setProjectRoot(cwd)
  setCurrentChatId('exact-lead-chat')
  client.setAttachTarget(undefined)
  let authenticated = true
  try {
    const access = captureManagedWorkspaceWorkerAccess(cwd, 'exact-lead-chat', () => true, () => authenticated)
    expect(access.read().freshness).toBe('empty')
    expect(access.exact()).toBe(true)
    expect(existsSync(join(profile, 'state'))).toBe(false)

    authenticated = false
    expect(access.exact()).toBe(false)
    expect(access.read()).toMatchObject({ freshness: 'unavailable', grants: [], workers: [] })
    expect(existsSync(join(profile, 'state'))).toBe(false)
  } finally {
    if (previousConfig === undefined) delete process.env.OPENBUFF_CONFIG_DIR
    else process.env.OPENBUFF_CONFIG_DIR = previousConfig
    if (previousRoot) setProjectRoot(previousRoot)
    if (previousChat) setCurrentChatId(previousChat)
    client.setAttachTarget(previousTarget)
    rmSync(root, { recursive: true, force: true })
  }
})
