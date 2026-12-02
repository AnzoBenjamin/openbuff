/**
 * P2-T8: truth table for `isProcessSupervisionEnabled`. Supervision is on by
 * default; only `0`/`false`/`no`/`off` (trimmed, case-insensitive) opt out.
 * Launchability (Bun runtime, child entry on disk, platform) is checked
 * separately and covered by supervised-spawn-launchable.test.ts. The
 * function takes a plain env record, so no process.env mutation is needed.
 */
import { selectSubagentSupervision } from '@codebuff/agent-runtime/tools/handlers/tool/spawn-agent-utils'
import * as supervisedSpawn from '@codebuff/agent-runtime/supervision/supervised-spawn'
import { createTestAgentRuntimeParams } from '@codebuff/common/testing/fixtures/agent-runtime'
import { describe, expect, it, spyOn } from 'bun:test'

import { getAgentRuntimeImpl, isProcessSupervisionEnabled } from '../impl/agent-runtime'

import type { AgentTemplate } from '@codebuff/common/types/agent-template'

describe('isProcessSupervisionEnabled truth table', () => {
  const cases: Array<[label: string, value: string | undefined, expected: boolean]> = [
    ['unset', undefined, true],
    ['empty string', '', true],
    ['whitespace only', '   ', true],
    ['1', '1', true],
    ['true', 'true', true],
    ['TRUE', 'TRUE', true],
    [' yes ', ' yes ', true],
    ['on', 'on', true],
    ['0', '0', false],
    ['false', 'false', false],
    ['False', 'False', false],
    [' no ', ' no ', false],
    ['OFF', 'OFF', false],
    ['garbage', 'garbage', true],
    ['nothing (not read as no)', 'nothing', true],
  ]

  for (const [label, value, expected] of cases) {
    it(`resolves ${label} => ${expected}`, () => {
      const env =
        value === undefined ? {} : { OPENBUFF_PROCESS_SUPERVISION: value }
      expect(isProcessSupervisionEnabled(env)).toBe(expected)
    })
  }
})

it('only the SDK-constructed launcher gets the joined-process registration', () => {
  // This test proves registration and routing, not process entry or OS isolation.
  const supported = spyOn(supervisedSpawn, 'isSupervisedSpawnSupported').mockReturnValue(true)
  const params = createTestAgentRuntimeParams()
  const agentTemplate = params.agentTemplate as AgentTemplate
  const spawnSupervised = async () => { throw new Error('registration cannot enter an adapter') }
  try {
    const builtin = getAgentRuntimeImpl({ ...params, processSupervision: 'require' })
    expect(builtin.spawnSupervised).toBeFunction()
    expect(selectSubagentSupervision({ ...builtin, agentTemplate })).toEqual({
      mode: 'require', backend: 'supervised-process',
    })
    const strict = getAgentRuntimeImpl({ ...params, processSupervision: 'require', spawnSupervised })
    expect(selectSubagentSupervision({ ...strict, agentTemplate })).toEqual({
      mode: 'require', backend: 'refused', reason: 'adapter-unverified',
    })
    const preferred = getAgentRuntimeImpl({ ...params, processSupervision: 'prefer', spawnSupervised })
    expect(preferred.spawnSupervised).toBe(spawnSupervised)
    expect(selectSubagentSupervision({ ...preferred, agentTemplate })).toEqual({
      mode: 'prefer', backend: 'supervised-adapter',
    })
  } finally {
    supported.mockRestore()
  }
})
