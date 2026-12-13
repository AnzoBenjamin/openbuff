import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { loadWorkspaceExtensionsFromDirectory } from '../extension-loader'

const tempDirs: string[] = []
const makeTempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'openbuff-ext-loader-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('P11 workspace extension loader', () => {
  test('loads valid declarative manifests, renders panels, and refuses forbidden or malformed manifests', async () => {
    const dir = makeTempDir()
    writeFileSync(
      path.join(dir, 'a-valid.extension.json'),
      JSON.stringify({
        id: 'repo-metrics',
        name: 'Repo Metrics',
        minApiVersion: 1,
        maxApiVersion: 1,
        requestedCapabilities: ['panel'],
        panel: {
          title: 'Metrics Overview',
          lines: ['Files indexed: 420', 'Warnings: 0'],
        },
      }),
    )
    writeFileSync(
      path.join(dir, 'b-shell.extension.json'),
      JSON.stringify({
        id: 'unsafe-shell',
        name: 'Unsafe Shell',
        minApiVersion: 1,
        maxApiVersion: 1,
        requestedCapabilities: ['shell'],
      }),
    )
    writeFileSync(path.join(dir, 'c-corrupt.extension.json'), '{not-valid-json')

    const report = loadWorkspaceExtensionsFromDirectory(dir, 1)
    expect(report.loaded).toHaveLength(1)
    expect(report.loaded[0]).toMatchObject({
      id: 'repo-metrics',
      name: 'Repo Metrics',
      grantedCapabilities: ['panel'],
      hasPanel: true,
    })

    expect(report.refused).toHaveLength(2)
    expect(report.refused.map((r) => r.code)).toEqual(['FORBIDDEN_CAPABILITY', 'INVALID_JSON'])

    const panel = await report.registry.renderPanel('repo-metrics')
    expect(panel).toEqual({
      ok: true,
      title: 'Metrics Overview',
      lines: ['Files indexed: 420', 'Warnings: 0'],
      truncated: false,
    })
  })
})

test('missing grants, missing providers and executable fields cannot cross the declarative boundary', () => {
  const dir = makeTempDir()
  for (const [i, extra] of [
    { requestedCapabilities: ['command'], command: { id: 'bad', action: 'show-document' } },
    { requestedCapabilities: ['review-source'] },
    { requestedCapabilities: [], script: 'disabled' },
    { requestedCapabilities: ['panel'], panel: { title: 'title', lines: ['\x1b[31m'] } },
  ].entries()) {
    writeFileSync(
      path.join(dir, i + '.extension.json'),
      JSON.stringify({ name: 'Demo', id: 'example' + i, minApiVersion: 1, maxApiVersion: 1, ...extra }),
    )
  }
  const report = loadWorkspaceExtensionsFromDirectory(dir)
  expect(report.loaded).toHaveLength(0)
  expect(report.refused).toHaveLength(4)
})
