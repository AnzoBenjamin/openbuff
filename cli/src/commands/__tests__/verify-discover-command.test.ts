import { expect, test } from 'bun:test'
import { runVerifyDiscoverCommand } from '../verify-discover-command'

const args = { targetPath: 'src/lib.rs', operation: 'build' as const, json: true }

test('prints one JSON result and distinguishes unavailable inspection from an invalid target', async () => {
  for (const [status, code] of [['unavailable', 2], ['invalid', 4]] as const) {
    const output: string[] = []
    expect(await runVerifyDiscoverCommand(args, {
      write: text => output.push(text),
      discover: async () => ({ ok: false, status, reason: 'fixture' }),
    })).toBe(code)
    expect(output).toHaveLength(1)
    expect(JSON.parse(output[0]!)).toMatchObject({ status, executed: false, coverage: 'discovery-only' })
  }
})

test('does not project manifest bodies or execution data from SDK discovery', async () => {
  const output: string[] = []
  expect(await runVerifyDiscoverCommand(args, {
    write: value => output.push(value),
    discover: async () => ({ ok: true, report: {
      schemaVersion: 1, sourcePath: args.targetPath, status: 'ambiguous-owner',
      lockfiles: [], owners: [{ descriptorId: 'one', root: '' }, { descriptorId: 'two', root: '' }], tools: [],
      packageExports: { marker: 'private-manifest-data' },
      policy: { status: 'unadmitted', reason: 'fixture' }, enforcement: { status: 'not-requested', reason: 'fixture' },
      coverage: { status: 'discovery-only', reason: 'fixture' },
    } }),
  })).toBe(3)
  expect(JSON.parse(output[0]!)).toMatchObject({ status: 'ambiguous', executed: false })
  expect(output[0]).not.toContain('private-manifest-data')
})
