import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadLocalAgents } from '../agents/load-agents'

const manifestName = 'agent-entrypoints.json'
const reader = `---
name: local-reader
description: Inspect source without editing it.
tools: [read_files]
---
Read the requested files.
`

let root: string
beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-agent-entrypoints-')),
  )
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

function writeModule(
  dir: string,
  relativePath: string,
  marker: string,
  id?: string,
) {
  const filePath = path.join(dir, relativePath)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(
    filePath,
    `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(path.join(root, `${marker}.marker`))}, 'imported')
${id ? `export default { id: ${JSON.stringify(id)}, displayName: 'Fixture', toolNames: [] }` : ''}
`,
  )
  return filePath
}

function writeManifest(dir: string, paths: unknown) {
  fs.writeFileSync(path.join(dir, manifestName), JSON.stringify(paths))
}

function imported(marker: string) {
  return fs.existsSync(path.join(root, `${marker}.marker`))
}

test('loads direct legacy code and declarative Markdown without evaluating nested artifacts', async () => {
  const direct = writeModule(root, 'direct.ts', 'direct', 'direct-agent')
  fs.writeFileSync(path.join(root, 'reader.md'), reader)
  const artifacts = [
    'sessions/reliability/evidence/replay.ts',
    'evidence/replay.js',
    'fixtures/replay.tsx',
    'scratch/replay.mjs',
    'generated/replay.cjs',
    'extensions/helper.ts',
    'snapshot.generated.js',
    'snapshot.fixture.mjs',
    'snapshot.test.tsx',
  ]
  for (const [index, file] of artifacts.entries()) {
    writeModule(root, file, `artifact-${index}`)
  }

  const { agents, validationErrors } = await loadLocalAgents({
    agentsPath: root,
    validate: true,
  })
  expect(artifacts.filter((_, index) => imported(`artifact-${index}`))).toEqual(
    [],
  )
  expect(imported('direct')).toBe(true)
  expect(Object.keys(agents).sort()).toEqual(['direct-agent', 'local-reader'])
  expect(agents['direct-agent']._sourceFilePath).toBe(direct)
  expect(agents['local-reader'].toolNames).toEqual(['read_files'])
  expect(validationErrors).toEqual([])
})

test('a manifest imports only exact declared code paths, including a legacy nested definition', async () => {
  const direct = writeModule(root, 'direct.ts', 'direct', 'direct-agent')
  const nested = writeModule(
    root,
    'team/legacy/reader.ts',
    'nested',
    'nested-agent',
  )
  writeModule(root, 'team/legacy/helper.ts', 'nested-helper')
  writeModule(root, 'other.mjs', 'undeclared-direct', 'undeclared-agent')
  fs.writeFileSync(path.join(root, 'reader.md'), reader)
  writeManifest(root, ['direct.ts', 'team/legacy/reader.ts'])

  const { agents, validationErrors } = await loadLocalAgents({
    agentsPath: root,
    validate: true,
  })
  expect(imported('undeclared-direct')).toBe(false)
  expect(imported('nested-helper')).toBe(false)
  expect(imported('direct')).toBe(true)
  expect(imported('nested')).toBe(true)
  expect(agents['direct-agent']._sourceFilePath).toBe(direct)
  expect(agents['nested-agent']._sourceFilePath).toBe(nested)
  expect(agents['local-reader'].toolNames).toEqual(['read_files'])
  expect(validationErrors).toEqual([])
})

test('a manifest cannot declare artifact paths, traversal, absolute paths or globs', async () => {
  const agentsDir = path.join(root, '.agents')
  const outside = writeModule(
    root,
    'outside/agent.ts',
    'outside',
    'outside-agent',
  )
  writeModule(agentsDir, 'nested/good.ts', 'good', 'good-agent')
  const artifacts = [
    'sessions/topic/agent.ts',
    'team/Evidence/agent.ts',
    'team/fixtures/agent.ts',
    'team/scratch/agent.ts',
    'team/generated/agent.ts',
    'team/agent.generated.ts',
  ]
  for (const [index, file] of artifacts.entries()) {
    writeModule(agentsDir, file, `artifact-${index}`, `artifact-${index}`)
  }
  const rejected = [...artifacts, '../outside/agent.ts', outside, 'nested/*.ts']
  writeManifest(agentsDir, ['nested/good.ts', ...rejected])

  const { agents, validationErrors } = await loadLocalAgents({
    agentsPath: agentsDir,
    validate: true,
  })
  expect(artifacts.filter((_, index) => imported(`artifact-${index}`))).toEqual(
    [],
  )
  expect(imported('outside')).toBe(false)
  expect(imported('good')).toBe(true)
  expect(Object.keys(agents)).toEqual(['good-agent'])
  expect(validationErrors.map((error) => error.filePath)).toEqual(
    rejected.map(() => path.join(agentsDir, manifestName)),
  )
  for (const [index, entry] of rejected.entries()) {
    expect(validationErrors[index].message).toContain(JSON.stringify(entry))
  }
})

test.each([
  { kind: 'malformed', content: '{ malformed', message: '' },
  {
    kind: 'oversized',
    content: '["direct.ts"]' + ' '.repeat(65_536),
    message: 'Manifest exceeds 64 KiB',
  },
])(
  '$kind manifest does not fall back to importing direct code or hide Markdown',
  async ({ content, message }) => {
    writeModule(root, 'direct.ts', 'direct', 'direct-agent')
    fs.writeFileSync(path.join(root, 'reader.md'), reader)
    fs.writeFileSync(path.join(root, manifestName), content)

    const { agents, validationErrors } = await loadLocalAgents({
      agentsPath: root,
      validate: true,
    })
    expect(imported('direct')).toBe(false)
    expect(Object.keys(agents)).toEqual(['local-reader'])
    expect(validationErrors).toEqual([
      expect.objectContaining({ filePath: path.join(root, manifestName) }),
    ])
    if (message) expect(validationErrors[0].message).toBe(message)
  },
)

test('untrusted discovery stays home-only; project and parent require opt-in', async () => {
  const home = path.join(root, 'home')
  const parent = path.join(root, 'parent')
  const project = path.join(parent, 'project')
  const projectAgents = path.join(project, '.agents')
  writeModule(path.join(home, '.agents'), 'direct.ts', 'home', 'home-agent')
  writeModule(
    path.join(parent, '.agents'),
    'direct.ts',
    'parent',
    'parent-agent',
  )
  writeModule(
    projectAgents,
    'direct.ts',
    'project-direct',
    'project-direct-agent',
  )
  writeModule(
    projectAgents,
    'team/reader.ts',
    'project-nested',
    'project-nested-agent',
  )
  fs.writeFileSync(path.join(projectAgents, 'reader.md'), reader)
  writeManifest(projectAgents, ['direct.ts', 'team/reader.ts'])
  const cwd = spyOn(process, 'cwd').mockReturnValue(project)
  const homedir = spyOn(os, 'homedir').mockReturnValue(home)
  try {
    const safe = await loadLocalAgents({ includeProjectAgents: false })
    expect(Object.keys(safe)).toEqual(['home-agent'])
    expect(imported('home')).toBe(true)
    for (const marker of ['parent', 'project-direct', 'project-nested']) {
      expect(imported(marker)).toBe(false)
    }

    const trusted = await loadLocalAgents({ includeProjectAgents: true })
    expect(Object.keys(trusted).sort()).toEqual([
      'home-agent',
      'local-reader',
      'parent-agent',
      'project-direct-agent',
      'project-nested-agent',
    ])
    for (const marker of ['parent', 'project-direct', 'project-nested']) {
      expect(imported(marker)).toBe(true)
    }
  } finally {
    cwd.mockRestore()
    homedir.mockRestore()
  }
})

test.skipIf(process.platform === 'win32')(
  'does not follow symlinked roots, manifests or entrypoint components',
  async () => {
    const home = path.join(root, 'home')
    const project = path.join(root, 'project')
    const outside = path.join(root, 'outside')
    const linkedManifestRoot = path.join(root, 'linked-manifest')
    const agentsDir = path.join(project, '.agents')
    writeModule(agentsDir, 'direct.ts', 'project', 'project-agent')
    const outsideModule = writeModule(
      outside,
      'agent.ts',
      'outside',
      'outside-agent',
    )
    writeModule(
      linkedManifestRoot,
      'direct.ts',
      'linked-manifest-fallback',
      'fallback-agent',
    )
    fs.mkdirSync(home)
    fs.symlinkSync(agentsDir, path.join(home, '.agents'), 'dir')
    fs.symlinkSync(outside, path.join(agentsDir, 'alias'), 'dir')
    fs.symlinkSync(outsideModule, path.join(agentsDir, 'alias.ts'), 'file')
    writeManifest(agentsDir, ['alias/agent.ts', 'alias.ts'])
    writeManifest(outside, ['direct.ts'])
    fs.symlinkSync(
      path.join(outside, manifestName),
      path.join(linkedManifestRoot, manifestName),
      'file',
    )

    const homedir = spyOn(os, 'homedir').mockReturnValue(home)
    try {
      expect(await loadLocalAgents({ includeProjectAgents: false })).toEqual({})
      const linkedEntries = await loadLocalAgents({
        agentsPath: agentsDir,
        validate: true,
      })
      expect(linkedEntries.agents).toEqual({})
      expect(linkedEntries.validationErrors).toHaveLength(2)
      const linkedManifest = await loadLocalAgents({
        agentsPath: linkedManifestRoot,
        validate: true,
      })
      expect(linkedManifest.agents).toEqual({})
      expect(linkedManifest.validationErrors).toHaveLength(1)
      for (const marker of ['project', 'outside', 'linked-manifest-fallback']) {
        expect(imported(marker)).toBe(false)
      }
    } finally {
      homedir.mockRestore()
    }
  },
)
