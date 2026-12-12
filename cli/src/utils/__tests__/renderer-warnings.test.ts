import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'

test('renderer captures runtime warnings once and restores stderr on destruction', () => {
  // Exercise the actual Bun warning printer and OpenTUI console in isolation.
  const child = spawnSync(process.execPath, ['--no-env-file', '-e', `
    import { createTestRenderer } from '@opentui/core/testing'
    import { EventEmitter } from 'node:events'
    import { routeRendererWarnings } from ${JSON.stringify(new URL('../renderer-warnings.ts', import.meta.url).href)}
    const observed = []
    const logged = []
    process.on('warning', warning => observed.push(warning.name))
    const before = process.listeners('warning')
    const { renderer } = await createTestRenderer({ exitSignals: [] })
    const printed = []
    const warn = console.warn
    console.warn = (...args) => printed.push(args)
    routeRendererWarnings(renderer, ({ name, message, stack }) => {
      logged.push({ name, message, stack })
    })
    const emitter = new EventEmitter()
    for (let i = 0; i < 11; i++) emitter.on('keypress', () => {})
    process.emitWarning('during render')
    await Bun.sleep(10)
    console.warn = warn
    renderer.destroy()
    await renderer.closed
    const after = process.listeners('warning')
    process.emitWarning('after destroy')
    await Bun.sleep(10)
    console.log(JSON.stringify({ observed, logged, printed,
      restored: after.length === before.length && before.every(fn => after.includes(fn)) }))
  `], { encoding: 'utf8', timeout: 10000 })
  expect(child.error).toBeUndefined()
  expect(child.status, child.stderr).toBe(0)
  expect(child.stderr).not.toContain('MaxListenersExceededWarning')
  expect(child.stderr).not.toContain('during render')
  expect(child.stderr).toContain('after destroy')
  const result = JSON.parse(child.stdout.trim())
  expect(result.printed).toEqual([])
  expect(result.restored).toBe(true)
  expect(result.observed).toEqual(['MaxListenersExceededWarning', 'Warning', 'Warning'])
  expect(result.logged).toHaveLength(2)
  expect(result.logged[0].message).toContain('11 keypress listeners')
  expect(result.logged[0].stack).toContain('MaxListenersExceededWarning')
  expect(result.logged[1].message).toBe('during render')
}, 15000)
