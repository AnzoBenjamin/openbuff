import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/** Elan proxies can install on first use, even for `lean --version`. Resolve
 * the active installed compiler offline and invoke that executable directly. */
export function resolveLeanCompiler(selected: string): string | undefined {
  try {
    const binary = fs.realpathSync(selected)
    const elan = path.join(path.dirname(binary), 'elan')
    const file = fs.statSync(binary)
    const manager = fs.statSync(elan, { throwIfNoEntry: false })
    if (!manager || file.ino !== manager.ino || file.dev !== manager.dev) return binary
    const state = spawnSync(elan, ['dump-state', '--no-net'], { encoding: 'utf8', timeout: 5_000 })
    if (state.status !== 0) return undefined
    const { installed, resolved_active: active } = JSON.parse(state.stdout).toolchains
    const name = active?.live?.Ok ?? active?.cached
    if (typeof name !== 'string' || name.endsWith('.tmp')) return undefined
    const selectedRoot = installed.find((t: { resolved_name: string }) => t.resolved_name === name)?.path
    if (!selectedRoot || !path.isAbsolute(selectedRoot)) return undefined
    const compiler = fs.realpathSync(path.join(selectedRoot, 'bin', 'lean'))
    const target = fs.statSync(compiler)
    return target.ino === manager.ino && target.dev === manager.dev ? undefined : compiler
  } catch {
    return undefined
  }
}
