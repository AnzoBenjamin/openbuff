import { createHash } from 'node:crypto'
import { cpus, networkInterfaces, release } from 'node:os'
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { countTokens } from '../packages/agent-runtime/src/util/token-counter'
import { getProjectStorageKey } from '../cli/src/project-files'

const root = resolve(import.meta.dir, '..')
const marker = 'B32 terminal input'
const composer = 'Enter a coding task'
const transcriptLength = 500
const fixtureReply = 'B32 response before interruption'
const fault = 'B32 controlled provider failure'
const pollMs = 5
const deadlineMs = 8_000
const shutdownMs = 2_000
const viewportSettleMs = 500
const hash = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex')

type Sample = {
  name: string
  run: number
  outcome: 'observed' | 'failed'
  value: number
  error?: string
}
type Budget = { p95Below: number }

export function summarize(samples: number[]) {
  if (
    !samples.length ||
    samples.some((sample) => !Number.isFinite(sample) || sample < 0)
  ) {
    throw new Error('Expected nonempty, finite, nonnegative samples')
  }
  const sorted = [...samples].sort((a, b) => a - b)
  const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1]!
  return {
    count: sorted.length,
    min: sorted[0]!,
    p50: percentile(0.5),
    p95: percentile(0.95),
    max: sorted.at(-1)!,
  }
}

export function checkBudgets(
  samples: Sample[],
  budgets: Record<string, Budget>,
  runs: number,
) {
  return Object.entries(budgets).flatMap(([name, { p95Below }]) => {
    const rows = samples.filter((sample) => sample.name === name)
    if (
      rows.length !== runs ||
      new Set(rows.map((row) => row.run)).size !== runs ||
      rows.some(
        (row) =>
          row.outcome !== 'observed' ||
          !Number.isInteger(row.run) ||
          row.run < 0 ||
          row.run >= runs ||
          !Number.isFinite(row.value) ||
          row.value < 0,
      )
    ) {
      return [`${name}: missing, duplicate or failed samples`]
    }
    const { p95 } = summarize(rows.map((row) => row.value))
    return Number.isFinite(p95Below) && p95Below > 0 && p95 < p95Below
      ? []
      : [`${name}: p95 ${p95} is not below ${p95Below}`]
  })
}

export function oldestTranscriptRow(frame: string): number | undefined {
  const rows = Array.from(
    frame.matchAll(/^\s+B32 transcript row (\d{3}) /gm),
    ([, id]) => Number(id),
  )
  return rows.length ? Math.min(...rows) : undefined
}

async function until<T>(read: () => T | undefined, what: string): Promise<T> {
  const expires = performance.now() + deadlineMs
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (performance.now() >= expires)
      throw new Error(`Timed out waiting for ${what}`)
    await Bun.sleep(pollMs)
  }
}

function run(options: string[], cwd?: string) {
  return Bun.spawnSync(options, {
    cwd,
    env: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
    timeout: deadlineMs,
  })
}

async function benchmark({
  output,
  archive,
  binary,
  runs,
  gate,
}: {
  output: string
  archive?: string
  binary: string
  runs: number
  gate: boolean
}) {
  if (process.platform !== 'linux')
    throw new Error('This benchmark requires Linux (/proc RSS and tmux)')
  if (
    Object.keys(networkInterfaces()).some((name) => name !== 'lo') ||
    !networkInterfaces().lo?.some(({ address }) => address === '127.0.0.1')
  )
    throw new Error(
      'Run the benchmark in a network namespace with only IPv4 loopback up',
    )
  const tmux = Bun.which('tmux')
  if (!tmux) throw new Error('This benchmark requires tmux')
  // tmux and the local relay both need short Unix socket paths.
  const cwd = realpathSync(mkdtempSync('/tmp/openbuff-b32-'))
  const socket = join(cwd, 'tmux.sock')
  const width = 100
  const height = 30
  const samples: Sample[] = []
  const failures: string[] = []
  let requests = 0
  let aborted = 0
  let streamsCancelled = 0
  let expected: 'none' | 'cancel' | 'failure' = 'none'
  let systemPrompt: string | undefined
  let unexpectedRequests = 0
  let version = ''
  const provider = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      requests++
      if (
        new URL(request.url).pathname !== '/v1/chat/completions' ||
        expected === 'none'
      ) {
        unexpectedRequests++
        return new Response('Unexpected fixture request', { status: 400 })
      }
      const body = (await request.json()) as {
        messages?: { role: string; content: unknown }[]
      }
      const system = body.messages
        ?.filter(({ role }) => role === 'system')
        .map(({ content }) => (typeof content === 'string' ? content : ''))
      if (expected === 'failure')
        return Response.json({ error: { message: fault } }, { status: 400 })
      systemPrompt = system?.join('\n') || undefined
      request.signal.addEventListener(
        'abort',
        () => {
          aborted++
        },
        { once: true },
      )
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'model', choices: [{ index: 0, delta: { content: fixtureReply }, finish_reason: null }] })}\n\n`,
            ),
          )
        },
        cancel() {
          streamsCancelled++
        },
      })
      return new Response(stream, {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    },
  })
  const env = {
    PATH: process.env.PATH,
    LANG: 'C.UTF-8',
    TERM: 'tmux-256color',
    OPENBUFF_TELEMETRY: '0',
    DO_NOT_TRACK: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    TMPDIR: cwd,
  }
  const tm = (args: string[], allowFailure = false) => {
    const result = Bun.spawnSync(
      [tmux, '-f', '/dev/null', '-S', socket, ...args],
      { env, timeout: shutdownMs },
    )
    if (!result.success && !allowFailure)
      throw new Error(`tmux ${args[0]}: ${result.stderr.toString().trim()}`)
    return result.stdout.toString().trimEnd()
  }
  const frame = () => tm(['capture-pane', '-p', '-t', 'b32:0.0'])
  const see = async (text: string, absent?: string) => {
    try {
      return await until(() => {
        const screen = frame()
        return screen.includes(text) && (!absent || !screen.includes(absent))
          ? screen
          : undefined
      }, JSON.stringify(text))
    } catch (error) {
      throw new Error(
        `${String(error)}\n${tm(['capture-pane', '-p', '-t', 'b32:0.0'], true)}`,
      )
    }
  }
  const key = (...keys: string[]) => tm(['send-keys', '-t', 'b32:0.0', ...keys])
  const type = (text: string) => tm(['send-keys', '-t', 'b32:0.0', '-l', text])
  const record = (name: string, run: number, value: number) =>
    samples.push({ name, run, value, outcome: 'observed' })
  const measure = async (
    name: string,
    n: number,
    fn: () => Promise<void> | void,
    start = performance.now(),
  ) => {
    try {
      await fn()
      record(name, n, performance.now() - start)
    } catch (error) {
      samples.push({
        name,
        run: n,
        value: performance.now() - start,
        outcome: 'failed',
        error: String(error),
      })
      throw error
    }
  }
  const entry = resolve(root, 'cli/src/binary-entry.ts')
  const source = binary === 'source'
  const cmd = (executable: string) =>
    source
      ? [process.execPath, '--no-env-file', '--no-install', entry]
      : [executable]
  const unpack = (destination: string) => {
    mkdirSync(destination)
    const result = run([
      'tar',
      '--no-same-owner',
      '-xzf',
      archive!,
      '-C',
      destination,
    ])
    if (!result.success || !existsSync(join(destination, binary)))
      throw new Error(`Archive did not install ${binary}: ${result.stderr}`)
    return join(destination, binary)
  }
  let testedBinary: string | undefined

  try {
    tm(['start-server', ';', 'set-option', '-s', 'exit-empty', 'off'])
    for (let n = 0; n < runs; n++) {
      try {
        const executable = archive
          ? await (async () => {
              let installed = ''
              await measure('installExtractMs', n, () => {
                installed = unpack(join(cwd, `install-${n}`))
              })
              testedBinary = installed
              return installed
            })()
          : source
            ? process.execPath
            : realpathSync(binary)
        const startVersion = performance.now()
        const versionResult = run(
          [...cmd(executable), '--version'],
          source ? root : cwd,
        )
        const observedVersion = versionResult.stdout.toString().trim()
        if (
          !versionResult.success ||
          versionResult.stderr.length ||
          !/^\d+\.\d+\.\d+\S*$/.test(observedVersion) ||
          (version && version !== observedVersion)
        ) {
          samples.push({
            name: 'versionMs',
            run: n,
            value: performance.now() - startVersion,
            outcome: 'failed',
            error: `${observedVersion}\n${versionResult.stderr}`,
          })
          throw new Error('Invalid version output')
        }
        version = observedVersion
        record('versionMs', n, performance.now() - startVersion)

        const project = join(cwd, `project-${n}`)
        const config = join(cwd, `profile-${n}`)
        const runtime = join(cwd, `runtime-${n}`)
        for (const path of [project, config, runtime])
          mkdirSync(path, { mode: 0o700 })
        const initialized = run(['git', 'init', '--quiet', project])
        if (!initialized.success)
          throw new Error(
            `Cannot initialize fixture project: ${initialized.stderr}`,
          )
        const providerFile = join(config, 'providers.json')
        writeFileSync(
          providerFile,
          JSON.stringify({
            indexing: { enabled: false },
            defaultModel: 'fixture/model',
            providers: {
              fixture: {
                type: 'openai-compatible',
                models: ['model'],
                baseURL: `${provider.url}v1`,
              },
            },
          }),
        )
        const profile = {
          ...env,
          OPENBUFF_CONFIG_DIR: config,
          OPENBUFF_PROVIDER_CONFIG: providerFile,
          XDG_RUNTIME_DIR: runtime,
          XDG_CONFIG_HOME: config,
          XDG_DATA_HOME: config,
          XDG_STATE_HOME: config,
          XDG_CACHE_HOME: config,
        }
        const relay = Bun.spawn(
          [...cmd(executable), '--openbuff-local-coordination'],
          {
            cwd: config,
            env: profile,
            stdin: 'ignore',
            stdout: 'ignore',
            stderr: 'inherit',
          },
        )
        try {
          const endpoint = join(
            config,
            'state',
            'coordination',
            'standalone',
            'endpoint',
          )
          await until(() => {
            if (relay.exitCode !== null)
              throw new Error(`Owned relay exited ${relay.exitCode}`)
            return existsSync(endpoint) || undefined
          }, 'owned relay endpoint')
          const start = (...args: string[]) =>
            tm([
              'new-session',
              '-d',
              '-s',
              'b32',
              '-c',
              project,
              '-x',
              String(width),
              '-y',
              String(height),
              ...Object.entries(profile).flatMap(([k, v]) =>
                v === undefined ? [] : ['-e', `${k}=${v}`],
              ),
              ...cmd(executable),
              ...args,
            ])
          const close = () => tm(['kill-session', '-t', 'b32'])
          const ready = async (name: string) => {
            await measure(name, n, async () => {
              start()
              const landing = await until(() => {
                const screen = frame()
                if (screen.includes('Workspace ·')) return 'workspace'
                if (screen.includes(composer)) return 'chat'
                return undefined
              }, 'Workspace or Chat landing')
              if (landing === 'workspace') {
                key('Escape')
                await see(composer)
              }
              type(marker)
              await see(marker)
            })
          }
          await ready('coldReadyToTypeMs')
          key('C-u')
          await see(composer, marker)
          await Bun.sleep(200)
          const pid = tm([
            'display-message',
            '-p',
            '-t',
            'b32:0.0',
            '#{pane_pid}',
          ])
          const rss = Number(
            readFileSync(`/proc/${pid}/status`, 'utf8').match(
              /^VmRSS:\s+(\d+) kB$/m,
            )?.[1],
          )
          if (!Number.isSafeInteger(rss) || rss <= 0)
            throw new Error('No CLI VmRSS observation')
          record('idleRssKiB', n, rss)
          await measure('keyToFrameMs', n, async () => {
            key('z')
            await see('│ z', composer)
          })
          close()

          await ready('warmReadyToTypeMs')
          close()
          const chatDir = join(
            config,
            'projects',
            getProjectStorageKey(project),
            'chats',
            'long',
          )
          mkdirSync(chatDir, { recursive: true })
          const row = (i: number) =>
            `B32 transcript row ${String(i).padStart(3, '0')} ${'rendering fixture '.repeat(6)}`
          writeFileSync(
            join(chatDir, 'chat-state.json'),
            JSON.stringify({
              version: 1,
              runState: { runOutcome: { termination: 'completed' } },
              messages: Array.from({ length: transcriptLength }, (_, i) => ({
                id: String(i),
                variant: 'user',
                content: row(i),
                timestamp: new Date(0).toISOString(),
              })),
            }),
          )
          await measure('longTranscriptToFrameMs', n, async () => {
            start('--continue', 'long')
            await see('B32 transcript row 496')
          })
          // The resume screen can paint before the initial scroll-to-bottom settles.
          await Bun.sleep(viewportSettleMs)
          const previous = oldestTranscriptRow(frame())
          if (previous === undefined)
            throw new Error('No transcript rows visible before paging')
          await measure('longTranscriptPageToFrameMs', n, async () => {
            key('PageUp')
            await until(() => {
              const oldest = oldestTranscriptRow(frame())
              return oldest !== undefined && oldest < previous
                ? oldest
                : undefined
            }, 'an older transcript row after Page Up')
          })
          close()

          start('--continue', 'long')
          await see(composer)
          const initialRequests = requests
          const initialAborts = aborted + streamsCancelled
          expected = 'cancel'
          systemPrompt = undefined
          type('Begin the cancellation fixture')
          await see('Begin the cancellation fixture')
          key('Enter')
          await see(fixtureReply)
          if (!systemPrompt || requests !== initialRequests + 1)
            throw new Error(
              'Expected exactly one provider request with a system prompt',
            )
          record('staticPromptTokens', n, countTokens(systemPrompt))
          await measure('cancelToIdleMs', n, async () => {
            key('Escape')
            await until(
              () => aborted + streamsCancelled > initialAborts || undefined,
              'provider disconnect',
            )
            await see('[response interrupted]')
            type('B32 input after interruption')
            await see('B32 input after interruption')
          })
          close()
          expected = 'none'
          start('--continue', 'long')
          await see(composer)
          expected = 'failure'
          type('Begin the provider failure fixture')
          await see('Begin the provider failure fixture')
          await measure('providerFailureToFrameMs', n, async () => {
            key('Enter')
            await see(fault)
          })
          if (requests !== initialRequests + 2 || unexpectedRequests)
            throw new Error('Unexpected provider request or retry')
          expected = 'none'
          close()
        } finally {
          expected = 'none'
          tm(['kill-session', '-t', 'b32'], true)
          relay.kill('SIGKILL')
          await relay.exited
        }
      } catch (error) {
        failures.push(`Run ${n + 1}: ${String(error)}`)
      }
    }
  } finally {
    provider.stop(true)
    tm(['kill-server'], true)
    const policyPath = join(root, 'docs/design/cli-overhaul/PERFORMANCE.json')
    const policy = JSON.parse(readFileSync(policyPath, 'utf8')).cliStartup as
      { budgets: Record<string, Budget>; runs: number } | undefined
    if (gate) {
      if (
        !policy ||
        !Object.keys(policy.budgets).length ||
        runs !== policy.runs
      )
        failures.push('Missing benchmark policy or incorrect gated run count')
      else failures.push(...checkBudgets(samples, policy.budgets, runs))
    }
    const summary = Object.fromEntries(
      [
        ...new Set(
          samples
            .filter((row) => row.outcome === 'observed')
            .map(({ name }) => name),
        ),
      ].map((name) => [
        name,
        summarize(
          samples
            .filter((row) => row.name === name && row.outcome === 'observed')
            .map((row) => row.value),
        ),
      ]),
    )
    const report = {
      schemaVersion: 1,
      scope: source
        ? 'source'
        : archive
          ? 'release archive'
          : 'standalone binary',
      version,
      runs,
      environment: {
        bun: Bun.version,
        node: process.versions.node,
        os: process.platform,
        kernel: release(),
        arch: process.arch,
        cpu: cpus()[0]?.model,
        tmux: run([tmux, '-V']).stdout.toString().trim(),
        revision: run(['git', '-C', root, 'rev-parse', 'HEAD'])
          .stdout.toString()
          .trim(),
        lockSha256: hash(readFileSync(join(root, 'bun.lock'))),
        benchmarkSha256: hash(readFileSync(import.meta.path)),
        archiveSha256: archive ? await hashFile(archive) : null,
        binarySha256: source
          ? null
          : (testedBinary ??
              (!archive && existsSync(binary) ? binary : undefined))
            ? await hashFile(testedBinary ?? binary)
            : null,
      },
      fixture: {
        width,
        height,
        transcriptLength,
        pollMs,
        deadlineMs,
        viewportSettleMs,
        cold: 'new workspace and profile; OS file cache not flushed',
        warm: 'second process in same profile, with caches retained',
        relay: 'already running outside startup measurement',
        provider:
          'loopback only, no credential or model; idle and startup must not request it',
      },
      requests,
      unexpectedRequests,
      samples,
      summary,
      failures,
    }
    try {
      mkdirSync(dirname(output), { recursive: true })
      writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  }
  if (failures.length) throw new Error(failures.join('\n'))
}

async function hashFile(path: string) {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(path)) digest.update(chunk)
  return digest.digest('hex')
}

if (import.meta.main) {
  const { parseArgs } = await import('node:util')
  const { values } = parseArgs({
    options: {
      binary: { type: 'string', default: 'source' },
      archive: { type: 'string' },
      output: { type: 'string' },
      runs: { type: 'string', default: '5' },
      gate: { type: 'boolean', default: false },
    },
  })
  const runs = Number(values.runs)
  if (
    !values.output ||
    !Number.isInteger(runs) ||
    runs < 1 ||
    runs > 30 ||
    (values.archive &&
      (!values.binary ||
        values.binary === 'source' ||
        values.binary.includes('/'))) ||
    (values.gate && values.binary !== 'source')
  ) {
    throw new Error(
      'Usage: bun scripts/measure-cli-baseline.ts --output FILE [--runs N] [--binary source|PATH|ARCHIVE_ENTRY] [--archive TAR] [--gate (source only)]',
    )
  }
  await benchmark({
    output: resolve(values.output),
    archive: values.archive && resolve(values.archive),
    binary: values.binary!,
    gate: values.gate!,
    runs,
  })
}
