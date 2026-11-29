import { expect, test } from 'bun:test'
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const fixture = test.skipIf(process.platform !== 'linux')

type Event = {
  status?: string
  jobId?: string
  owner?: boolean
  consumers?: number
}

async function until<T>(
  check: () => T | undefined | false,
  detail: () => string,
) {
  const expires = performance.now() + 8_000
  do {
    const seen = check()
    if (seen) return seen as T
    await Bun.sleep(40)
  } while (performance.now() < expires)
  throw new Error(`Timed out observing owned service fixture: ${detail()}`)
}

fixture(
  'private approvals drive exactly one service, preserve a borrower, and retire before the owner exits',
  async () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), 'openbuff-service-cli-')),
    )
    const cwd = join(root, 'worktree')
    const profile = join(root, 'profile')
    const home = join(root, 'home')
    const runtime = join(root, 'runtime')
    for (const path of [cwd, profile, home, runtime])
      mkdirSync(path, { mode: 0o700 })
    const config = join(root, 'provider.json')
    writeFileSync(
      config,
      JSON.stringify({
        defaultModel: 'fixture/test',
        providers: {
          fixture: {
            type: 'openai-compatible',
            models: ['test'],
            baseURL: 'http://127.0.0.1:9/v1',
          },
        },
      }),
    )
    const entry = resolve(import.meta.dir, '../index.tsx')
    const env = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      XDG_CONFIG_HOME: home,
      XDG_RUNTIME_DIR: runtime,
      OPENBUFF_CONFIG_DIR: profile,
      OPENBUFF_PROVIDER_CONFIG: config,
      DO_NOT_TRACK: '1',
      OPENBUFF_TELEMETRY: '0',
    }
    type Child = ReturnType<typeof spawn>
    const children: Child[] = []
    function spawn(args: string[]) {
      return Bun.spawn([process.execPath, entry, ...args], {
        env,
        cwd,
        stdout: 'pipe',
        stderr: 'pipe',
        stdin: 'ignore',
      })
    }
    function start(args: string[]) {
      const child = spawn(args)
      children.push(child)
      let stdout = '',
        stderr = ''
      async function collect(
        stream: ReadableStream<Uint8Array>,
        append: (text: string) => void,
      ) {
        const reader = stream.getReader()
        const decoder = new TextDecoder()
        try {
          for (;;) {
            const part = await reader.read()
            if (part.done) break
            append(decoder.decode(part.value, { stream: true }))
          }
          append(decoder.decode())
        } finally {
          reader.releaseLock()
        }
      }
      const capture = Promise.all([
        collect(child.stdout, (text) => {
          stdout += text
        }),
        collect(child.stderr, (text) => {
          stderr += text
        }),
      ])
      const events = () =>
        stdout
          .split('\n')
          .slice(0, -1)
          .flatMap((line): Event[] => {
            try {
              return [JSON.parse(line) as Event]
            } catch {
              return []
            }
          })
      return { child, capture, events, detail: () => `${stdout}\n${stderr}` }
    }
    async function run(...args: string[]) {
      const { child, capture, detail } = start(args)
      const timer = setTimeout(() => child.kill('SIGKILL'), 8_000)
      try {
        const code = await child.exited
        await capture
        return { code, text: detail() }
      } finally {
        clearTimeout(timer)
      }
    }
    const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('probe') })
    const port = probe.port!
    probe.stop(true)
    const url = `http://127.0.0.1:${port}/`
    writeFileSync(join(cwd, 'fixture-service.ts'), `
      import { appendFileSync } from 'node:fs'
      const server = Bun.serve({hostname: '127.0.0.1', port: ${port}, fetch: () => new Response('owned fixture service')})
      appendFileSync('.owned-launches', 'launch\\n')
      console.log('SERVICE-READY')
      setTimeout(() => server.stop(true), 30_000)
    `)
    const executable = process.execPath.replace(/'/g, "'\\''")
    const approve = () =>
      run(
        'service',
        'approve',
        'fixture',
        '--command',
        `exec '${executable}' --no-env-file --no-install ./fixture-service.ts`,
        '--ready-line',
        'SERVICE-READY',
        '--port',
        String(port),
        '--json',
      )
    const use = () => start(['service', 'use', 'fixture', '--json'])
    try {
      expect((await run('service', 'use', 'fixture')).code).toBe(1)
      expect((await approve()).code).toBe(0)
      expect(existsSync(join(cwd, '.owned-launches'))).toBe(false)
      expect((await run('service', 'list', '--json')).text).toContain(
        `"services":[{"name":"fixture","ports":[${port}]}]`,
      )
      const relay = start(['--openbuff-local-coordination'])
      await until(
        () =>
          existsSync(
            join(profile, 'state', 'coordination', 'standalone', 'endpoint'),
          ),
        relay.detail,
      )
      const a = use(),
        b = use()
      const [first, second] = await Promise.all([
        until(() => a.events().find((row) => row.status === 'ready'), a.detail),
        until(() => b.events().find((row) => row.status === 'ready'), b.detail),
      ])
      expect(first.jobId).toBe(second.jobId)
      expect(first.owner).not.toBe(second.owner)
      expect(await fetch(url, { signal: AbortSignal.timeout(1_000) }).then((response) => response.text())).toBe('owned fixture service')
      expect(readFileSync(join(cwd, '.owned-launches'), 'utf8')).toBe(
        'launch\n',
      )
      const owner = first.owner ? a : b
      const borrower = first.owner ? b : a
      expect((await run('service', 'revoke', 'fixture', '--json')).code).toBe(0)
      expect((await run('service', 'use', 'fixture')).code).toBe(1)
      const fetchService = async () => fetch(url, { signal: AbortSignal.timeout(1_000) }).then((response) => response.text(),
        (error: unknown) => `socket unavailable: ${String(error)}\n${owner.detail()}\n${borrower.detail()}`)
      expect(await fetchService()).toBe('owned fixture service')
      owner.child.kill('SIGINT')
      expect(
        await until(
          () => owner.events().find((row) => row.status === 'holding'),
          owner.detail,
        ),
      ).toMatchObject({ consumers: 1 })
      expect(owner.child.exitCode).toBeNull()
      expect(borrower.child.exitCode).toBeNull()
      expect(await fetchService()).toBe('owned fixture service')
      borrower.child.kill('SIGINT')
      await until(
        () => owner.events().some((row) => row.status === 'stopped'),
        owner.detail,
      )
      await until(
        () => owner.child.exitCode !== null && borrower.child.exitCode !== null,
        () => `${owner.detail()}\n${borrower.detail()}`,
      )
      expect(owner.child.exitCode).toBe(0)
      expect(borrower.child.exitCode).toBe(0)
      // Confirm kernel port release, not just metadata retirement.
      const rebound = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response('released') })
      rebound.stop(true)
      // Final publication, not just a local successful exit: the same
      // name/ports can be approved and used again without a stuck reservation.
      expect((await approve()).code).toBe(0)
      const again = use()
      const restarted = await until(
        () => again.events().find((row) => row.status === 'ready'),
        again.detail,
      )
      expect(restarted.jobId).not.toBe(first.jobId)
      const forced = await run(
        'service',
        'stop',
        'fixture',
        '--force',
        '--json',
      )
      expect(forced.code).toBe(0)
      expect(forced.text).toContain(
        'Force stop may interrupt 1 active lease(s)',
      )
      expect(forced.text).toContain('"status":"stopped"')
      await until(() => again.child.exitCode !== null, again.detail)
      const afterForce = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response('released again') })
      afterForce.stop(true)
    } finally {
      for (const child of children)
        if (child.exitCode === null && child.signalCode === null)
          child.kill('SIGTERM')
      const timer = setTimeout(() => {
        for (const child of children)
          if (child.exitCode === null && child.signalCode === null)
            child.kill('SIGKILL')
      }, 2_000)
      await Promise.allSettled(children.map((child) => child.exited))
      clearTimeout(timer)
      rmSync(root, { force: true, recursive: true })
    }
  },
  50_000,
)
