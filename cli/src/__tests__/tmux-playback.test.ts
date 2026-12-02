import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseCliArgs } from '../cli-args'
import { localTmuxPlaybackOptions, selectInteractiveTmuxExecutable } from '../utils/local-tmux-playback'

const flag = '--tmux-playback-executable'
const tty = { input: true, output: true }
const executable = realpathSync(process.execPath)
const parse = (...args: string[]) => parseCliArgs(['node', 'openbuff', ...args], { version: 'fixture', exitOverride: true })
const turn = () => ({ planOrReplay: false, sandboxMode: 'unrestricted' as const, signal: new AbortController().signal, ownsLocalTurn: () => true })

afterEach(() => selectInteractiveTmuxExecutable(undefined))

describe('owned tmux operator selection', () => {
  test('reads one TUI option, not prompt text or absent defaults', () => {
    expect(parse(flag, executable, 'inspect').tmuxPlaybackExecutable).toBe(executable)
    expect(parse('inspect').tmuxPlaybackExecutable).toBeUndefined()
    expect(parse('--', flag, executable).tmuxPlaybackExecutable).toBeUndefined()
    expect(localTmuxPlaybackOptions(turn())).toBeUndefined()
  })

  test.each([
    ['duplicate', [flag, executable, flag, executable]],
    ['PLAN', ['--plan', flag, executable]],
    ['attach', ['--attach', '--serve-socket', '/unused/fixture', flag, executable]],
    ['headless', ['run', flag, executable, 'inspect']],
    ['serve', ['serve', flag, executable]],
  ] as const)('cannot configure playback via %s', (_label, args) => {
    expect(() => parse(...args)).toThrow()
  })

  test('noninteractive selection does not establish a grant', () => {
    for (const terminals of [{ input: false, output: true }, { input: true, output: false }]) {
      expect(() => selectInteractiveTmuxExecutable(executable, terminals)).toThrow(/interactive Linux/)
      expect(localTmuxPlaybackOptions(turn())).toBeUndefined()
    }
  })

  test.skipIf(process.platform !== 'linux')('refuses relative, missing, non-file and symlink selections', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ob-tmux-selection-'))
    try {
      const symlink = join(dir, 'alias')
      symlinkSync(executable, symlink)
      for (const candidate of ['relative', dir, symlink, join(dir, 'missing'), `${dir}/../missing`]) {
        expect(() => selectInteractiveTmuxExecutable(candidate, tty)).toThrow(/canonical absolute/)
        expect(localTmuxPlaybackOptions(turn())).toBeUndefined()
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test.skipIf(process.platform !== 'linux')('registration exists only for the active unrestricted local turn', () => {
    selectInteractiveTmuxExecutable(executable, tty)
    expect(localTmuxPlaybackOptions(turn())?.customToolDefinitions?.map((tool) => tool.toolName)).toEqual(['openbuff_tmux_playback'])
    expect(localTmuxPlaybackOptions({ ...turn(), planOrReplay: true })).toBeUndefined()
    expect(localTmuxPlaybackOptions({ ...turn(), sandboxMode: 'project' })).toBeUndefined()
    expect(localTmuxPlaybackOptions({ ...turn(), ownsLocalTurn: undefined })).toBeUndefined()
    expect(localTmuxPlaybackOptions({ ...turn(), ownsLocalTurn: () => false })).toBeUndefined()
    expect(localTmuxPlaybackOptions({ ...turn(), signal: AbortSignal.abort() })).toBeUndefined()
  })
})
