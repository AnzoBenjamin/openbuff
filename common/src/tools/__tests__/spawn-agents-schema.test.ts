import { describe, expect, it } from 'bun:test'

import { spawnAgentInlineParams } from '../params/tool/spawn-agent-inline'
import { agentHandoffSchema } from '../../types/agent-handoff'

import {
  buildSpawnAgentsProviderInputSchema,
  spawnAgentsParams,
} from '../params/tool/spawn-agents'

describe('spawn_agents handoff schema', () => {
  it('accepts string context for model-generated handoffs', () => {
    const result = spawnAgentsParams.inputSchema.safeParse({
      agents: [
        {
          agent_type: 'editor',
          prompt: 'Implement the requested change.',
          handoff: { context: 'Use the existing dashboard patterns.' },
        },
      ],
    })

    expect(result.success).toBe(true)
  })

  it('accepts compact file evidence with freshness metadata', () => {
    const result = spawnAgentsParams.inputSchema.safeParse({
      agents: [
        {
          agent_type: 'editor',
          handoff: {
            schemaVersion: 1,
            taskId: 'T1',
            role: 'editor',
            objective: 'Update the runtime safely.',
            requirements: [],
            acceptanceCriteria: [],
            context: [
              {
                path: 'src/runtime.ts',
                symbols: ['run'],
                reason: 'Primary implementation path',
                confidence: 'confirmed',
                freshnessHash: 'sha256:abc',
              },
            ],
            nonGoals: [],
            findings: [],
            permissions: {
              readablePaths: ['src/runtime.ts'],
              writablePaths: ['src/runtime.ts'],
              allowedTools: ['read_files', 'str_replace'],
            },
          },
        },
      ],
    })

    expect(result.success).toBe(true)
  })

  it('rejects a versioned handoff that does not satisfy the canonical AgentHandoff schema', () => {
    const result = spawnAgentsParams.inputSchema.safeParse({
      agents: [
        {
          agent_type: 'editor',
          handoff: { schemaVersion: 1, objective: 'x' },
        },
      ],
    })

    expect(result.success).toBe(false)
  })

  const compilerHandoff = () => ({
    schemaVersion: 1,
    taskId: 'nested-cargo-repair',
    role: 'repair-editor',
    objective: 'Resolve the confirmed compiler finding.',
    requirements: [],
    acceptanceCriteria: [],
    context: [],
    nonGoals: [],
    findings: [
      {
        id: 'VF-0123456789abcdef',
        text: 'mismatched types',
        files: ['crates/nested/src/lib.rs'],
        snapshotFingerprint: `v3:${'a'.repeat(64)}`,
        diagnostic: {
          version: 1,
          hook: 'cargo clippy',
          code: 'E0308',
          source: 'cargo',
          range: {
            start: { line: 2, column: 5 },
            end: { line: 2, column: 12 },
          },
          validationRoot: 'crates/nested',
          validationRootIdentity: { dev: '10', ino: '20' },
          configuredCommand: 'b'.repeat(64),
          sourceVersion: `sha256:${'c'.repeat(64)}:100`,
          pathProvenance: {
            version: 1,
            basis: 'host-cargo-json',
            sourceRoot: '',
            rootIdentity: { dev: '10', ino: '15' },
          },
        },
      },
    ],
    permissions: {
      readablePaths: ['crates/nested/**'],
      writablePaths: ['crates/nested/src/lib.rs'],
      allowedTools: ['read_files', 'edit_transaction'],
    },
  })

  for (const basis of ['absolute-project', 'host-cargo-json'])
    it(`preserves ${basis} compiler root identity through both spawn schemas`, () => {
      const handoff = compilerHandoff()
      handoff.findings[0]!.diagnostic.pathProvenance.basis = basis
      const entry = { agent_type: 'repair-editor', handoff }
      expect(agentHandoffSchema.parse(handoff).findings[0]!.diagnostic).toEqual(
        handoff.findings[0]!.diagnostic,
      )
      expect(
        spawnAgentsParams.inputSchema.parse({ agents: [entry] }).agents[0]!
          .handoff,
      ).toMatchObject(handoff)
      expect(
        spawnAgentInlineParams.inputSchema.parse(entry).handoff,
      ).toMatchObject(handoff)
    })

  for (const patch of [
    { validationRootIdentity: { dev: 1, ino: '20' } },
    { validationRootIdentity: { dev: '10', ino: '../20' } },
    { validationRootIdentity: { dev: '10', ino: '20', trusted: true } },
    {
      pathProvenance: {
        version: 1,
        basis: 'configured-cargo',
        sourceRoot: '',
        rootIdentity: { dev: '10', ino: '15' },
      },
    },
    {
      pathProvenance: {
        version: 1,
        basis: 'host-cargo-json',
        sourceRoot: 'crates/nested',
        rootIdentity: { dev: '10', ino: '15' },
      },
    },
    { sourceVersion: 'current' },
    { trusted: true },
  ])
    it(`retains strict diagnostic validation for ${JSON.stringify(patch)}`, () => {
      const handoff = compilerHandoff()
      Object.assign(handoff.findings[0]!.diagnostic, patch)
      const entry = { agent_type: 'repair-editor', handoff }
      expect(agentHandoffSchema.safeParse(handoff).success).toBe(false)
      expect(
        spawnAgentsParams.inputSchema.safeParse({ agents: [entry] }).success,
      ).toBe(false)
      expect(spawnAgentInlineParams.inputSchema.safeParse(entry).success).toBe(
        false,
      )
    })

  it('repairs double-stringified lists and stringified agent entries', () => {
    const entry = {
      agent_type: 'file-picker',
      params: { directories: ['src', 'cli'] },
    }
    for (const agents of [
      JSON.stringify(JSON.stringify([entry])),
      [JSON.stringify(entry)],
    ]) {
      const result = spawnAgentsParams.inputSchema.safeParse({ agents })
      expect(result.success).toBe(true)
      if (result.success) expect(result.data.agents).toEqual([entry])
    }
  })

  it('repairs a JSON-stringified agent-specific array inside params', () => {
    const result = spawnAgentsParams.inputSchema.safeParse({
      agents: [
        {
          agent_type: 'security-reviewer',
          params: {
            changed_files: JSON.stringify(['src/a.ts', 'src/b.ts']),
          },
        },
      ],
    })

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.agents[0]?.params?.changed_files).toEqual([
        'src/a.ts',
        'src/b.ts',
      ])
    }
  })

  it('repairs a provider-tagged Basher command into params.command', () => {
    const command =
      'ls -la /tmp/garden-rose-evidence/ 2>/dev/null; echo "---"; ls -la assets/garden/'
    const result = spawnAgentsParams.inputSchema.safeParse({
      agents: [
        {
          agent_type: 'basher',
          params: `command</arg_key><arg_value>${command}`,
        },
      ],
    })

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.agents[0]?.params).toEqual({ command })
    }
  })
})

describe('spawn_agents common params fields', () => {
  it('accepts owned_paths, snapshot_id, changed_files+snapshot_fingerprint, manager+operation, and repoUrl', () => {
    const result = spawnAgentsParams.inputSchema.safeParse({
      agents: [
        {
          agent_type: 'git-committer',
          params: { owned_paths: ['src/runtime.ts'] },
        },
        {
          agent_type: 'accessibility-reviewer',
          params: {
            snapshot_id:
              'v3:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          },
        },
        {
          agent_type: 'security-reviewer',
          params: {
            changed_files: ['src/runtime.ts'],
            snapshot_fingerprint: 'opaque-token',
          },
        },
        {
          agent_type: 'dependency-manager',
          params: { manager: 'bun', operation: 'add' },
        },
        {
          agent_type: 'librarian',
          params: { repoUrl: 'https://github.com/owner/repo' },
        },
      ],
    })

    expect(result.success).toBe(true)
  })
})

describe('live-catalog spawn enum', () => {
  const catalogSchema = buildSpawnAgentsProviderInputSchema([
    'file-picker',
    'general-agent',
  ])

  it('accepts visible hyphenated types and the underscore alias', () => {
    for (const agent_type of ['file-picker', 'general-agent', 'file_picker']) {
      expect(
        catalogSchema.safeParse({ agents: [{ agent_type }] }).success,
      ).toBe(true)
    }
  })

  it('rejects a hallucinated agent that is not in the live catalog', () => {
    for (const agent_type of ['researcher', 'file-explorer']) {
      expect(
        catalogSchema.safeParse({ agents: [{ agent_type }] }).success,
      ).toBe(false)
    }
  })

  it('falls back to a free-form agent_type string when the visible list is empty', () => {
    const openSchema = buildSpawnAgentsProviderInputSchema([])
    expect(
      openSchema.safeParse({
        agents: [{ agent_type: 'researcher' }],
      }).success,
    ).toBe(true)
  })
})
