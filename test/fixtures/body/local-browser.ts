/** B33 installed proof. No builds, dependency installs, or real provider requests.
 *
 * bun --no-env-file --no-install run test/fixtures/body/local-browser.ts \
 *   --local-fixture-only --evidence-dir /path/to/new/owned/evidence
 *
 * Select the compiled ELF with OPENBUFF_B33_CLI, the locally installed/extracted
 * npm package with OPENBUFF_B33_SDK, and the binaries with
 * OPENBUFF_AGENT_BROWSER_PATH and CHROME_PATH (select the actual Chromium ELF).
 * For the SDK, OPENBUFF_B33_RESEARCHER can point at the selected build's
 * bundled-agents.generated.ts or its serialized researcher-web JSON export.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

import type { ChildProcessWithoutNullStreams } from 'node:child_process'

// Deliberately no imports of production source or test doubles for its tools.
type Row = Record<string, any>
type Surface = 'cli' | 'acp' | 'sdk'
const script = fileURLToPath(import.meta.url)
const repo = path.resolve(path.dirname(script), '../../..')
const surfaces: Surface[] = ['cli', 'acp', 'sdk']
const timeoutMs = 75_000
const address = '93.184.216.34'
const origin = `http://${address}`
const finalUrl = `${origin}/guide`
const title = 'Openbuff B33 local guide'
const article = 'The B33 fixture measured 42 rendered observations.'
const placeholder = 'Waiting for the local fact.'
const agent = 'researcher-web'
const model = 'b33-scripted'
const question = 'What did the local guide measure?'
const blockedQuestion = 'What is reported by the throttled page?'
const prompt = `${question} Use ${origin}/start. ${blockedQuestion}`
const browserPin = 'c4351f3802ffa5254d8c69f20a52e2fcf56925c6016fcf4203db25a07d811379'
const sysPath = '/usr/bin:/bin'
const canary = 'OPENBUFF_B33_BROWSER_CANARY'
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const sourceHash = sha(article)
const sourceId = `web:${sha(JSON.stringify([finalUrl, sourceHash, 'agent-browser', false]))}`
const errorText = (error: unknown) => error instanceof Error ? error.stack ?? error.message : String(error)
const jsonFile = (file: string, value: unknown) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
const jsonLine = (file: string, value: unknown) => fs.appendFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 })
const mkdir = (dir: string) => (fs.mkdirSync(dir, { mode: 0o700 }), dir)
const exists = (file: string) => fs.existsSync(file)
const readJson = (file: string): Row => JSON.parse(fs.readFileSync(file, 'utf8'))

async function fileHash(file: string) {
  const digest = createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk)
  return digest.digest('hex')
}
async function fileIdentity(file: string) {
  return { path: fs.realpathSync(file), bytes: fs.statSync(file).size, sha256: await fileHash(file) }
}
function selected(name: string) {
  const value = process.env[name]
  assert(value && path.isAbsolute(value), `Set ${name} to an absolute installed path`)
  return fs.realpathSync(value)
}
async function elf(name: string) {
  const file = selected(name)
  assert(fs.statSync(file).isFile(), `${name}: not a regular file`)
  fs.accessSync(file, fs.constants.X_OK)
  const fd = fs.openSync(file, 'r')
  const magic = Buffer.alloc(4)
  try { fs.readSync(fd, magic) } finally { fs.closeSync(fd) }
  assert.equal(magic.toString('hex'), '7f454c46', `${name}: select the compiled native executable, not a launcher script`)
  return fileIdentity(file)
}
function command(argv: string[]) {
  const result = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8', timeout: 8_000 })
  assert.equal(result.status, 0, `${argv.join(' ')}: ${result.error?.message ?? result.stderr}`)
  return result.stdout.trim()
}
function version(executable: string) {
  const argv = [executable, '--version']
  return { argv, stdout: command(argv) }
}

function options() {
  const { values } = parseArgs({ options: {
    'local-fixture-only': { type: 'boolean' },
    'preflight-only': { type: 'boolean' },
    'evidence-dir': { type: 'string' },
    'manifest': { type: 'string' },
    'surface': { type: 'string', default: 'all' },
  } })
  assert(values['local-fixture-only'], 'Pass --local-fixture-only to run the isolated B33 fixture')
  assert(values['evidence-dir'], 'Specify a new --evidence-dir')
  const mode = values.surface
  assert(mode === 'all' || surfaces.includes(mode as Surface), '--surface must be all, cli, acp, or sdk')
  return { evidence: path.resolve(values['evidence-dir']), manifest: values.manifest, preflight: !!values['preflight-only'], cells: mode === 'all' ? surfaces : [mode as Surface] }
}

async function enterNamespace(args: ReturnType<typeof options>) {
  const uid = process.getuid?.(), gid = process.getgid?.()
  assert(process.platform === 'linux' && process.arch === 'x64' && uid && gid !== undefined, 'B33 requires a non-root Linux x64 invocation')
  const parent = fs.realpathSync(path.dirname(args.evidence))
  assert.equal(fs.statSync(parent).uid, uid, 'Evidence parent directory must be owned by the caller')
  const evidence = mkdir(path.join(parent, path.basename(args.evidence)))
  const scratch = fs.mkdtempSync('/tmp/ob-b33-fixture-')
  const netns = fs.readlinkSync('/proc/self/ns/net')
  // Outer namespace has only lo; inner user mapping keeps Chromium non-root
  // without changing ownership on disk or disabling its sandbox.
  const argv = ['/usr/bin/unshare', '-Urn', '--', '/usr/bin/bash', '-ec',
    `ip link set lo up; ip addr add ${address}/32 dev lo; sysctl -q -w net.ipv4.ip_unprivileged_port_start=0; exec unshare --user --map-user="$1" --map-group="$2" -- "\${@:3}"`,
    'b33', String(uid), String(gid), process.execPath, '--no-env-file', '--no-install', 'run', script,
    '--local-fixture-only', '--evidence-dir', evidence,
    '--surface', args.cells.length === 1 ? args.cells[0]! : 'all',
    ...(args.manifest ? ['--manifest', path.resolve(args.manifest)] : []),
    ...(args.preflight ? ['--preflight-only'] : []),
  ]
  const env = {
    PATH: sysPath, HOME: scratch, TMPDIR: scratch, LANG: 'C.UTF-8',
    XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch, XDG_CACHE_HOME: scratch, XDG_RUNTIME_DIR: scratch,
    B33_OUTSIDE_NETNS: netns, B33_OUTSIDE_UID: String(uid), B33_OUTSIDE_GID: String(gid),
    ...Object.fromEntries(['OPENBUFF_B33_CLI', 'OPENBUFF_B33_SDK', 'OPENBUFF_B33_RESEARCHER', 'OPENBUFF_AGENT_BROWSER_PATH', 'CHROME_PATH']
      .flatMap((key) => process.env[key] ? [[key, process.env[key]]] : [])),
  }
  jsonFile(path.join(evidence, 'launcher.json'), { argv, cwd: scratch, environment: env, netns, uid, gid })
  let launcherExit: number | null = null
  let launcherSignal: NodeJS.Signals | null = null
  try {
    const child = spawn(argv[0]!, argv.slice(1), { cwd: scratch, env, stdio: 'inherit' })
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve([code, signal]))
    })
    launcherExit = code
    launcherSignal = signal
    process.exitCode = code ?? 1
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
    jsonFile(path.join(evidence, 'launcher-exit.json'), { launcherExit, launcherSignal, scratchRemoved: !exists(scratch) })
  }
}

function namespace() {
  const uid = process.getuid?.(), gid = process.getgid?.()
  const netns = fs.readlinkSync('/proc/self/ns/net')
  assert(uid && String(uid) === process.env.B33_OUTSIDE_UID && String(gid) === process.env.B33_OUTSIDE_GID, 'Expected the caller UID/GID, mapped and non-root')
  assert(process.env.B33_OUTSIDE_NETNS && netns !== process.env.B33_OUTSIDE_NETNS, 'Refusing to bind outside the isolated network namespace')
  const map = (kind: string) => fs.readFileSync(`/proc/self/${kind}_map`, 'utf8').trim().split(/\s+/).map(Number)
  const uidMap = map('uid'), gidMap = map('gid')
  assert.deepEqual(uidMap, [uid, 0, 1])
  assert.deepEqual(gidMap, [gid, 0, 1])
  const links: Row[] = JSON.parse(command(['ip', '-j', 'address']))
  assert.deepEqual(links.map((link) => link.ifname), ['lo'], 'A non-loopback network interface exists')
  assert(links[0]?.flags.includes('UP'))
  assert(links[0]?.addr_info.some((item: Row) => item.local === address && item.prefixlen === 32), 'Missing isolated docs address')
  const routes: Row[] = ['-4', '-6'].flatMap((family) => JSON.parse(command(['ip', '-j', family, 'route', 'show', 'table', 'all'])))
  assert(routes.every((row) => row.dev === 'lo' && ['local', 'broadcast'].includes(row.type)), 'Found a route beyond namespace-local addresses')
  const portFloor = fs.readFileSync('/proc/sys/net/ipv4/ip_unprivileged_port_start', 'utf8').trim()
  assert.equal(portFloor, '0')
  return { netns, uid, gid, uidMap, gidMap, links, routes, portFloor }
}

function checkObservation(value: Row) {
  assert.equal(value.status, 'ok', JSON.stringify(value))
  assert.equal(value.result, article)
  assert.deepEqual({ ...value.source, observedAt: undefined, artifact: undefined }, {
    url: finalUrl, title, excerpt: article, textSha256: sourceHash,
    sourceId, coverage: 'complete', backend: 'agent-browser', observedAt: undefined, artifact: undefined,
  })
  assert(Number.isFinite(Date.parse(value.source.observedAt)), 'Missing retrieval time')
  assert.equal(value.source.artifact?.mediaType, 'text/plain')
}

const calls = [
  { label: 'static', input: { url: `${origin}/start`, documentMode: 'direct' } },
  { label: 'open', input: { browser: { type: 'open', url: `${origin}/start` } } },
  { label: 'wait', input: { browser: { type: 'wait_for_text', text: article } } },
  { label: 'read', input: { browser: { type: 'read' } } },
  { label: 'png', input: { browser: { type: 'screenshot' } } },
  { label: 'pdf', input: { browser: { type: 'pdf' } } },
  { label: 'missing', input: { browser: { type: 'open', url: `${origin}/missing` } } },
  { label: 'denied', input: { browser: { type: 'open', url: 'http://127.0.0.1/unadmitted' } } },
  { label: 'rate', input: { browser: { type: 'open', url: `${origin}/rate` } } },
  { label: 'cooldown', input: { browser: { type: 'open', url: `${origin}/rate` } } },
] as const
const callId = (label: string) => `call_b33_${label}`

function verifyTool(label: string, value: Row) {
  if (label === 'static') {
    assert.equal(value.backend, 'search', JSON.stringify(value))
    assert.equal(value.source?.url, finalUrl, JSON.stringify(value))
    assert(value.source.excerpt.includes(placeholder) && !value.source.excerpt.includes(article), 'Static read unexpectedly had rendered content (or missed the placeholder)')
    return
  }
  assert.equal(value.backend, 'agent-browser', JSON.stringify(value))
  const status = label === 'missing' ? 'error' : label === 'denied' ? 'denied' : ['rate', 'cooldown'].includes(label) ? 'blocked' : 'ok'
  assert.equal(value.status, status, `${label}: ${JSON.stringify(value)}`)
  if (label === 'read') checkObservation(value)
  if (status !== 'ok') {
    assert(value.errorMessage && !value.source && !value.artifact, `${label} cannot supply source evidence`)
    if (label === 'missing') assert.equal(value.errorMessage, 'HTTP 404')
    if (label === 'rate') assert.equal(value.retryAfterSeconds, 15)
    if (label === 'cooldown') assert(value.retryAfterSeconds > 0 && value.retryAfterSeconds <= 15)
  } else {
    assert.equal(value.url, finalUrl)
    if (label === 'png') assert.equal(value.artifact?.mediaType, 'image/png')
    if (label === 'pdf') assert.equal(value.artifact?.mediaType, 'application/pdf')
  }
}

function outputFromObserved(read: Row, blocked: Row) {
  return {
    questions: [
      { question, status: 'answered', answer: read.source.excerpt, citations: [read.source.url], sourceIds: [read.source.sourceId] },
      { question: blockedQuestion, status: 'failed', answer: blocked.errorMessage, citations: [] },
    ],
    // The runtime must replace this minimal list with its authentic observations.
    sources: [{ url: read.source.url, title: read.source.title }],
    skippedQuestions: [blockedQuestion],
  }
}

const html = `<!doctype html><meta charset=utf-8><title>${title}</title><link rel="icon" href="data:,"><article><p id="fact">${placeholder}</p></article><script>fetch("./fact").then(response => response.text()).then(text => document.querySelector("#fact").textContent = text)</script>`
function fixtureServers(out: string, sample: () => void) {
  const observed = new Map<string, Row>()
  const docs: Row[] = []
  const requests: Row[] = []
  let providerError: string | undefined
  let settled = false
  let releaseFact: () => void
  const factReady = new Promise<void>((resolve) => { releaseFact = resolve })
  let factTimer: ReturnType<typeof setTimeout> | undefined
  const site = Bun.serve({ hostname: address, port: 80, async fetch(req) {
    sample()
    const pathname = new URL(req.url).pathname
    const entry: Row = { at: new Date().toISOString(), method: req.method, url: req.url, pathname,
      userAgent: req.headers.get('user-agent'), authorized: req.headers.has('authorization'), cookie: req.headers.has('cookie') }
    docs.push(entry)
    const reply = (body: string | null, status: number, headers: Record<string, string> = {}) => {
      Object.assign(entry, { status, respondedAt: new Date().toISOString() })
      jsonLine(path.join(out, 'http.ndjson'), entry)
      return new Response(body, { status, headers: { 'cache-control': 'no-store', ...headers } })
    }
    if (req.method !== 'GET') return reply(null, 405)
    switch (pathname) {
      case '/start': return reply(null, 302, { location: finalUrl })
      case '/guide': return reply(html, 200, { 'content-type': 'text/html; charset=utf-8' })
      case '/fact': await factReady; return reply(article, 200, { 'content-type': 'text/plain; charset=utf-8' })
      case '/missing': return reply('<title>Missing document</title><p>Not found.</p>', 404, { 'content-type': 'text/html' })
      case '/rate': return reply('<title>Rate limited</title><p>Try later.</p>', 429, { 'content-type': 'text/html', 'retry-after': '15' })
      default: return reply(null, pathname === '/favicon.ico' ? 204 : 404)
    }
  } })
  const stream = (index: number, name: string, label: string, input: unknown) => {
    const chunk = (delta: Row, finish_reason: string | null) => `data: ${JSON.stringify({
      id: `chatcmpl-b33-${index}`, object: 'chat.completion.chunk', created: 0, model,
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`
    return new Response(chunk({ role: 'assistant', tool_calls: [{
      index: 0, id: callId(label), type: 'function', function: { name, arguments: JSON.stringify(input) },
    }] }, null) + chunk({}, 'tool_calls') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  }
  let provider: ReturnType<typeof Bun.serve>
  try {
    provider = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
      sample()
      const index = requests.length
      const row: Row = { index, at: new Date().toISOString(), method: req.method, path: new URL(req.url).pathname }
      requests.push(row)
      try {
        assert.equal(req.method, 'POST')
        assert.equal(row.path, '/v1/chat/completions')
        assert(!providerError && !settled, 'Unexpected extra provider inference')
        const body = await req.json() as Row
        row.body = body
        assert.equal(body.model, model)
        assert.equal(body.stream, true)
        const tools = body.tools.map((tool: Row) => tool.function.name)
        assert(tools.includes('web_search') && tools.includes('set_output'), `Research tool catalog unavailable: ${tools.join(', ')}`)
        if (index === 0) {
          const messages = JSON.stringify(body.messages)
          assert(messages.includes('suggested decomposition into seed questions') && messages.includes('Research backend: auto.'), 'Did not observe the bundled researcher generator bootstrap')
          assert(messages.includes(question), 'Initial research question is missing from the provider request')
        } else {
          const previous = calls[index - 1]!
          const message = body.messages.filter((item: Row) => item.role === 'tool' && item.tool_call_id === callId(previous.label))
            .map((item: Row) => { try { return JSON.parse(item.content) } catch { return undefined } })
            .find((item: Row | undefined) => item?.backend)
          assert(message, `No real ${previous.label} tool result was returned to the provider`)
          verifyTool(previous.label, message)
          observed.set(previous.label, message)
        }
        const call = calls[index]
        const name = call ? 'web_search' : 'set_output'
        const label = call?.label ?? 'output'
        const input = call?.input ?? outputFromObserved(observed.get('read')!, observed.get('rate')!)
        row.reply = { id: callId(label), name, input }
        row.status = 200
        if (label === 'wait') factTimer = setTimeout(releaseFact, 250)
        if (!call) settled = true
        return stream(index, name, label, input)
      } catch (error) {
        providerError ??= errorText(error)
        row.error = providerError
        row.status = 400
        return Response.json({ error: { message: providerError } }, { status: 400 })
      } finally {
        jsonLine(path.join(out, 'provider.ndjson'), row)
      }
    } })
  } catch (error) {
    site.stop(true)
    throw error
  }
  return {
    baseURL: `${provider.url.origin}/v1`, observed,
    check() {
      assert(!providerError, providerError)
      assert(settled && requests.length === calls.length + 1, `Incomplete scripted provider sequence (${requests.length} requests)`)
      assert.deepEqual(docs.filter((row) => row.pathname !== '/favicon.ico').map((row) => [row.pathname, row.status]), [
        ['/start', 302], ['/guide', 200], ['/start', 302], ['/guide', 200], ['/fact', 200], ['/missing', 404], ['/rate', 429],
      ])
      assert(docs.every((row) => !row.authorized && !row.cookie), 'Docs received unexpected credentials')
      const fact = docs.find((row) => row.pathname === '/fact')!
      assert(fact.respondedAt > requests[2]!.at, 'Dynamic content was released before the wait tool was requested')
    },
    failure: () => providerError,
    close() { clearTimeout(factTimer); releaseFact(); site.stop(true); provider.stop(true) },
  }
}

function selectedSdk() {
  const selection = selected('OPENBUFF_B33_SDK')
  const root = fs.statSync(selection).isDirectory() ? selection : path.resolve(path.dirname(selection), '..')
  assert(root !== path.join(repo, 'sdk'), 'Select an installed/extracted SDK, not the workspace package')
  const manifest = path.join(root, 'package.json')
  assert(exists(manifest), 'OPENBUFF_B33_SDK must be the extracted npm package root (or its dist/index.mjs), with offline dependencies installed')
  const pkg = readJson(manifest)
  assert.equal(pkg.name, '@openbuff/sdk')
  assert.equal(pkg.exports?.['.']?.import, './dist/index.mjs')
  const entry = path.join(root, 'dist/index.mjs')
  assert.equal(fs.realpathSync(entry), entry, 'SDK entry must be the packaged file, not a symlink to the checkout')
  assert(selection === root || selection === entry, 'OPENBUFF_B33_SDK must select the package root or dist/index.mjs')
  return { entry, manifest, version: pkg.version }
}

function researcher() {
  const filename = process.env.OPENBUFF_B33_RESEARCHER
    ? selected('OPENBUFF_B33_RESEARCHER') : path.join(repo, 'cli/src/agents/bundled-agents.generated.ts')
  assert(exists(filename), 'Set OPENBUFF_B33_RESEARCHER to the selected build’s serialized researcher-web definition or generated agent catalog')
  const data = fs.readFileSync(filename, 'utf8')
  const prefix = 'export const bundledAgents: Record<string, any> = '
  const start = data.indexOf(prefix)
  const record: Row = start === -1 ? JSON.parse(data) : JSON.parse(data.slice(start + prefix.length, data.indexOf('\n};', start) + 2))
  const definition = record.id === agent ? record : record[agent]
  assert.equal(definition?.id, agent)
  assert.equal(typeof definition.handleSteps, 'string', 'Use the actual serialized agent, not a live function or a fixture agent')
  assert(definition.handleSteps.includes('suggested decomposition into seed questions'))
  return { filename, definition }
}

async function sdkWorker(entry: string, definition: string) {
  // The SDK is a library, not an NDJSON process. Preserve diagnostics on
  // stderr while reserving this worker's stdout for the explicit event sink.
  console.log = (...args: unknown[]) => { console.error(...args) }
  const { OpenbuffClient } = await import(pathToFileURL(entry).href)
  assert.equal(typeof OpenbuffClient, 'function', `Missing public OpenbuffClient in ${entry}`)
  const cwd = process.cwd()
  const client = new OpenbuffClient({
    cwd, projectFiles: {}, knowledgeFiles: {}, userKnowledgeFiles: {}, repositoryIntelligence: false,
    configReadFs: undefined, harnessStateDir: path.join(cwd, '.harness'), projectContextMode: 'paths',
    hostConfiguration: {
      environment: process.env, platform: process.platform, invocationCwd: cwd, projectRoot: cwd,
      home: { kind: 'none' }, globals: { kind: 'disabled' },
      selection: { kind: 'explicit', path: process.env.OPENBUFF_PROVIDER_CONFIG, required: true },
      trust: { ancestorConfig: false, projectReadableRoots: false, projectConfig: 'untrusted' },
    },
    recordExecution: (event: Row) => jsonLine(process.env.B33_EXECUTION_LOG!, event),
  })
  const state = await client.run({
    agent, agentDefinitions: [readJson(definition)], prompt, runTimeoutMs: timeoutMs,
    browserEvidenceDelivery: 'inline', handleEvent: (event: Row) => process.stdout.write(`${JSON.stringify(event)}\n`),
  })
  process.stdout.write(`${JSON.stringify({ type: 'sdk_result', output: state.output, runOutcome: state.runOutcome })}\n`)
}

function proc(pid: number) {
  try {
    const line = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = line.slice(line.lastIndexOf(') ') + 2).trim().split(/\s+/)
    return { pid, state: fields[0]!, ppid: +fields[1]!, group: +fields[2]!, session: +fields[3]!, startTicks: fields[19]! }
  } catch { return undefined }
}
const procLink = (file: string) => { try { return fs.readlinkSync(file) } catch { return undefined } }
const procFields = (file: string) => { try { return fs.readFileSync(file, 'utf8').split('\0').filter(Boolean) } catch { return [] } }
const sameProcess = (row: { pid: number; startTicks: string }) => {
  const current = proc(row.pid)
  return current?.startTicks === row.startTicks ? current : undefined
}
const alive = (row: { pid: number; startTicks: string }) => {
  const current = sameProcess(row)
  return current && !['Z', 'X'].includes(current.state)
}

function observeProcesses() {
  type Process = NonNullable<ReturnType<typeof proc>>
  type Launch = Process & { exe?: string; argv: string[]; cwd?: string; netns?: string; seenAt: string }
  type Browser = Launch & { role: 'chrome' | 'daemon'; work: string; environment: Row; binary: Promise<string | undefined> }
  const descendants = new Map<string, Launch>()
  const browsers = new Map<string, Browser>()
  let root: Process | undefined
  const note = (process: Process): Launch => ({ ...process, seenAt: new Date().toISOString(),
    argv: procFields(`/proc/${process.pid}/cmdline`), exe: procLink(`/proc/${process.pid}/exe`),
    cwd: procLink(`/proc/${process.pid}/cwd`), netns: procLink(`/proc/${process.pid}/ns/net`),
  })
  function sample() {
    if (!root) return
    const owned = new Set([...descendants.values()].filter((row) => sameProcess(row)).map((row) => row.pid))
    if (sameProcess(root)) owned.add(root.pid)
    const groups = new Set([...browsers.values()].filter((row) => sameProcess(row)).map((row) => row.group))
    let remaining = fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)).map((pid) => proc(+pid)).filter((row): row is Process => !!row)
    for (;;) {
      const next = remaining.filter((row) => !owned.has(row.pid) && (owned.has(row.ppid) || groups.has(row.group)))
      if (!next.length) break
      for (const row of next) {
        owned.add(row.pid)
        const key = `${row.pid}:${row.startTicks}`
        const launch = note(row)
        descendants.set(key, launch)
        const daemon = launch.exe?.match(/^(\/tmp\/ob-rweb-[A-Za-z0-9]{6})\/agent-browser$/)?.[1]
        const chrome = launch.argv.find((arg) => /^--user-data-dir=\/tmp\/ob-rweb-[A-Za-z0-9]{6}\/chrome$/.test(arg))
        const work = daemon ?? (chrome && !launch.argv.some((arg) => arg.startsWith('--type=')) ? path.dirname(chrome.slice('--user-data-dir='.length)) : undefined)
        if (!work || row.state === 'Z') continue
        const env = Object.fromEntries(procFields(`/proc/${row.pid}/environ`).map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]))
        browsers.set(key, {
          ...launch, role: daemon ? 'daemon' : 'chrome', work,
          environment: {
            home: env.HOME, socketDirectory: env.AGENT_BROWSER_SOCKET_DIR,
            noWebMcp: env.AGENT_BROWSER_NO_WEBMCP, noVersionCheck: env.AGENT_BROWSER_NO_VERSION_CHECK,
            canaryPresent: canary in env, providerKeyPresent: 'OPENAI_API_KEY' in env, keys: Object.keys(env).sort(),
          },
          binary: fileHash(`/proc/${row.pid}/exe`).catch(() => undefined),
        })
        groups.add(row.group)
      }
      remaining = remaining.filter((row) => !owned.has(row.pid))
    }
  }
  const remaining = () => [...descendants.values()].filter(alive)
  return {
    attach(pid: number) { root = proc(pid) }, sample,
    async observed() { return Promise.all([...browsers.values()].map(async ({ binary, ...row }) => ({ ...row, sha256: await binary }))) },
    async cleanup() {
      for (let i = 0; i < 40; i++) {
        sample()
        if (!remaining().length && [...browsers.values()].every((row) => !exists(row.work))) break
        await Bun.sleep(50)
      }
      const living = remaining()
      const work = [...new Set([...browsers.values()].map((row) => row.work))]
      const productRemoved = work.filter((dir) => !exists(dir))
      // Failure recovery is explicitly separate from product cleanup proof.
      for (const row of living) if (alive(row)) { try { process.kill(row.pid, 'SIGKILL') } catch {} }
      for (let i = 0; i < 20 && remaining().length; i++) await Bun.sleep(50)
      const leftAfterRecovery = remaining().map((row) => row.pid)
      const fixtureRemoved: string[] = []
      if (!leftAfterRecovery.length) for (const dir of work.filter((dir) => exists(dir))) {
        const info = fs.lstatSync(dir)
        if (!info.isDirectory() || info.uid !== process.getuid?.()) continue
        fs.rmSync(dir, { recursive: true, force: true })
        fixtureRemoved.push(dir)
      }
      return { root, observed: [...descendants.values()], living: living.map((row) => row.pid),
        zombies: [...descendants.values()].filter((row) => sameProcess(row)?.state === 'Z').map((row) => row.pid),
        productRemoved, fixtureRemoved, work, leftAfterRecovery }
    },
  }
}

function transport(argv: string[], cwd: string, env: Record<string, string>, out: string, isAcp: boolean) {
  const child: ChildProcessWithoutNullStreams = spawn(argv[0]!, argv.slice(1), { cwd, env, detached: true, stdio: 'pipe' })
  const frames: Row[] = []
  const stdout = path.join(out, 'stdout.ndjson')
  const stderr = fs.createWriteStream(path.join(out, 'stderr.log'), { flags: 'wx', mode: 0o600 })
  let failure: string | undefined
  const pending = new Map<number, (frame: Row) => void>()
  let id = 0
  let expired = false
  let forced = false
  const halt = () => { if (child.exitCode === null && child.signalCode === null) { forced = true; child.kill('SIGKILL') } }
  const send = (frame: Row) => {
    jsonLine(path.join(out, 'stdin.ndjson'), frame)
    child.stdin.write(`${JSON.stringify(frame)}\n`)
  }
  child.stdin.on('error', (error) => { failure ??= errorText(error) })
  child.stderr.pipe(stderr)
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on('line', (line: string) => {
    fs.appendFileSync(stdout, `${line}\n`, { mode: 0o600 })
    try {
      const frame = JSON.parse(line) as Row
      assert(frame && typeof frame === 'object' && !Array.isArray(frame))
      frames.push(frame)
      if (!isAcp) return
      assert.equal(frame.jsonrpc, '2.0', 'Non-ACP stdout frame')
      if (frame.id !== undefined && frame.method !== undefined) {
        send({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'Fixture does not approve reverse requests' } })
        throw new Error(`Unexpected ACP reverse request ${frame.method}`)
      }
      if (frame.id !== undefined) {
        const resolve = pending.get(frame.id)
        assert(resolve, `Unsolicited ACP response ${frame.id}`)
        pending.delete(frame.id)
        resolve(frame)
      }
    } catch (error) {
      failure ??= `Invalid ${isAcp ? 'ACP' : 'event'} wire: ${errorText(error)}`
      halt()
    }
  })
  const started = new Date().toISOString()
  const timer = setTimeout(() => { expired = true; halt() }, timeoutMs + 5_000)
  const closed = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('error', (error) => { failure ??= errorText(error) })
    child.once('close', (exitCode, signal) => resolve({ exitCode, signal }))
  })
  closed.then(() => clearTimeout(timer))
  if (!isAcp) child.stdin.end()
  return {
    child, frames, closed, halt,
    async rpc(method: string, params: object) {
      const request = ++id
      const response = new Promise<Row>((resolve) => pending.set(request, resolve))
      send({ jsonrpc: '2.0', id: request, method, params })
      const reply = await Promise.race([response, closed.then((exit) => { throw new Error(`ACP closed during ${method}: ${failure ?? JSON.stringify(exit)}`) })])
      assert(!reply.error, `${method}: ${JSON.stringify(reply.error)}`)
      return reply.result as Row
    },
    async receipt() {
      const exit = await closed
      if (!stderr.closed) await new Promise<void>((resolve) => stderr.once('close', resolve))
      return { ...exit, argv, cwd, childPid: child.pid, environmentKeys: Object.keys(env).sort(), started, finished: new Date().toISOString(), failure, expired, forced }
    },
  }
}

function only<T>(items: T[], message: string): T {
  assert.equal(items.length, 1, message)
  return items[0]!
}
function bytesFromBase64(data: unknown) {
  assert.equal(typeof data, 'string', 'No inline browser evidence bytes')
  const decoded = Buffer.from(data as string, 'base64')
  assert.equal(decoded.toString('base64'), data, 'Non-canonical inline browser bytes')
  return decoded
}
function contentOf(update: Row) {
  return (update.content as Row[] | undefined)?.map((part) => part.type === 'content' ? part.content as Row : part) ?? []
}
function media(surface: Surface, tmp: string, out: string, label: string, value: Row, update: Row) {
  const receipt: Row = label === 'read' ? value.source.artifact : value.artifact
  assert(receipt, `${surface}: ${label} lacked an artifact receipt`)
  const evidence = surface === 'acp' ? update._meta?.['openbuff.dev']?.browserEvidence : update.browserEvidence
  const delivery = only<Row>((evidence ?? []).filter((entry: Row) => entry.artifact.sha256 === receipt.sha256), `${surface}: ${label} lacked one matching browserEvidence entry`)
  const { uri, ...metadata } = delivery.artifact
  assert.deepEqual(surface === 'acp' ? { ...metadata, path: uri } : metadata, receipt)
  let bytes: Buffer
  if (surface === 'acp') {
    assert.equal(receipt.path, `openbuff://browser/${receipt.sha256}`)
    assert.equal(delivery.status, 'inline')
    assert.equal(update.rawOutput, undefined, 'ACP must not echo raw browser output')
    const embedded = only<Row>(contentOf(update).filter((part) => part.type === 'resource' && part.resource.uri === receipt.path), `${label}: no matching ACP inline resource`)
    assert.equal(embedded.resource.mimeType, receipt.mediaType)
    bytes = typeof embedded.resource.text === 'string' ? Buffer.from(embedded.resource.text) : bytesFromBase64(embedded.resource.blob)
  } else {
    assert(path.isAbsolute(receipt.path) && receipt.path.startsWith(`${tmp}${path.sep}`), 'Browser receipt points outside the owned run temp directory')
    assert.equal(fs.realpathSync(receipt.path), receipt.path, 'Browser receipt resolves through a symlink')
    assert(fs.lstatSync(receipt.path).isFile())
    const local = fs.readFileSync(receipt.path)
    if (delivery.status === 'inline') {
      bytes = bytesFromBase64(delivery.data)
      assert.deepEqual(bytes, local, 'Inline and retained browser bytes disagree')
    } else {
      assert.equal(surface, 'cli', 'Packaged SDK did not honor browserEvidenceDelivery=inline')
      assert.equal(delivery.status, 'local')
      bytes = local
    }
  }
  assert.equal(bytes.length, receipt.bytes)
  assert.equal(sha(bytes), receipt.sha256)
  assert(Date.parse(receipt.expiresAt) > Date.now(), 'Artifact was unavailable during the fixture')
  if (label === 'read') assert.deepEqual(bytes, Buffer.from(article))
  if (label === 'png') {
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    assert.equal(bytes.subarray(12, 16).toString('ascii'), 'IHDR')
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [receipt.width, receipt.height])
    assert(receipt.width > 0 && receipt.height > 0, 'Invalid screenshot dimensions')
  }
  if (label === 'pdf') {
    assert.equal(bytes.subarray(0, 5).toString('ascii'), '%PDF-')
    assert(bytes.subarray(-1024).includes('%%EOF'), 'Incomplete PDF')
  }
  const retained = { read: 'rendered.txt', png: 'screenshot.png', pdf: 'print.pdf' }[label]!
  fs.writeFileSync(path.join(out, retained), bytes, { mode: 0o600, flag: 'wx' })
  return { receipt, retained, delivery: delivery.status }
}

function checkClient(surface: Surface, frames: Row[], terminal: Row | undefined, sessionId: string | undefined, tmp: string, out: string, provider: ReturnType<typeof fixtureServers>) {
  const updates = surface === 'acp'
    ? frames.filter((frame) => frame.method === 'session/update').map((frame) => {
        assert.equal(frame.params.sessionId, sessionId)
        return frame.params.update as Row
      }) : frames
  const toolCall = (label: string) => only(updates.filter((u) => (u.type === 'tool_call' || u.sessionUpdate === 'tool_call') && u.toolCallId === callId(label)), `${surface}: missing ${label} call`)
  const resultEvent = (label: string) => only(updates.filter((u) => u.toolCallId === callId(label) && (u.type === 'tool_result' || (u.sessionUpdate === 'tool_call_update' && ['failed', 'completed'].includes(u.status)))), `${surface}: no unique terminal ${label} result`)
  const jsonValue = (u: Row) => surface === 'acp'
    ? JSON.parse(only(contentOf(u).filter((block) => block.type === 'text'), 'ACP tool result missing JSON text').text) as Row
    : only<Row>(u.output.filter((part: Row) => part.type === 'json'), 'Missing tool JSON result').value as Row
  const deliveries: Row = {}
  const statuses: Row = {}
  for (const { label, input } of calls) {
    const start = toolCall(label)
    assert.equal(start.toolName ?? start.title, 'web_search')
    const sent = start.input ?? start.rawInput
    for (const [key, expected] of Object.entries(input)) assert.deepEqual(sent[key], expected)
    const response = resultEvent(label)
    const value = jsonValue(response)
    verifyTool(label, value)
    statuses[label] = value.status ?? 'static_observed'
    if (surface === 'acp') assert.equal(response.status, ['missing', 'denied', 'rate', 'cooldown'].includes(label) ? 'failed' : 'completed')
    if (['read', 'png', 'pdf'].includes(label)) {
      const actual = media(surface, tmp, out, label, value, response)
      const fromProvider = provider.observed.get(label)!
      assert.equal(actual.receipt.sha256, (fromProvider.artifact ?? fromProvider.source.artifact).sha256)
      deliveries[label] = actual
    }
  }
  let output: Row | undefined
  let answered: Row
  if (surface === 'acp') {
    output = terminal?._meta?.['openbuff.dev']?.research
    assert(output, 'The ACP client did not receive the accepted research report')
    answered = output.questions[0]
    assert.equal(output.sources[0]?.sourceId, sourceId)
    assert.equal(output.sources[0]?.textSha256, sourceHash)
    assert.deepEqual(output.skippedQuestions, [blockedQuestion])
  } else {
    const emittedOutput = toolCall('output')
    answered = (emittedOutput.input ?? emittedOutput.rawInput).questions[0]
    assert.equal(jsonValue(resultEvent('output')).message, 'Output set', 'Structured citation was not accepted')
  }
  assert.deepEqual(answered.citations, [finalUrl])
  assert.deepEqual(answered.sourceIds, [sourceId])
  if (surface === 'acp') {
    assert.equal(terminal?.stopReason, 'end_turn')
    assert.equal(terminal?._meta?.['openbuff.dev']?.runOutcome?.termination, 'completed')
    assert(!JSON.stringify(frames).includes(`${tmp}/ob-web-evidence-`), 'ACP exposed a host artifact pathname')
  } else {
    const finish = only(frames.filter((event) => event.type === 'finish'), 'No unique finish event')
    assert.equal(finish.runOutcome?.termination, 'completed')
    const final = only(frames.filter((event) => event.type === (surface === 'cli' ? 'result' : 'sdk_result')), 'No structured output reached the client')
    if (surface === 'sdk') assert.equal(final.output.type, 'structuredOutput')
    output = surface === 'cli' ? final.output : final.output.value
    assert(output)
    assert.deepEqual(output.questions, [answered, {
      question: blockedQuestion, status: 'failed', answer: 'HTTP 429', citations: [], sourceIds: [],
    }])
    assert.deepEqual(output.sources, [provider.observed.get('read')!.source])
    assert.deepEqual(output.skippedQuestions, [blockedQuestion])
    assert.deepEqual(output.artifacts.map((artifact: Row) => artifact.sha256), [deliveries.png.receipt.sha256, deliveries.pdf.receipt.sha256])
  }
  return { statuses, deliveries, output, citation: answered, terminal }
}

async function runCell(surface: Surface, evidence: string, host: Row, native: Row, chrome: Row) {
  const out = mkdir(path.join(evidence, surface))
  const scratch = mkdir(path.join(process.env.HOME!, surface))
  const project = mkdir(path.join(scratch, 'project'))
  const tmp = mkdir(path.join(scratch, 'tmp'))
  const config = path.join(scratch, 'provider.json')
  const env = {
    PATH: sysPath, HOME: mkdir(path.join(scratch, 'home')), TMPDIR: tmp, LANG: 'C.UTF-8', TERM: 'dumb',
    XDG_CONFIG_HOME: mkdir(path.join(scratch, 'xdg-config')), XDG_DATA_HOME: mkdir(path.join(scratch, 'xdg-data')),
    XDG_CACHE_HOME: mkdir(path.join(scratch, 'xdg-cache')), XDG_RUNTIME_DIR: mkdir(path.join(scratch, 'xdg-runtime')),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    OPENBUFF_CONFIG_DIR: mkdir(path.join(scratch, 'openbuff')), OPENBUFF_PROVIDER_CONFIG: config,
    OPENBUFF_AGENT_BROWSER_PATH: native.path, CHROME_PATH: chrome.path,
    OPENBUFF_TELEMETRY: '0', DO_NOT_TRACK: '1', BUN_OPTIONS: '--no-env-file',
    OPENAI_API_KEY: 'synthetic-b33-credential-not-a-provider-key', [canary]: 'not-for-browser',
    B33_EXECUTION_LOG: path.join(out, 'execution.ndjson'),
  }
  const monitor = observeProcesses()
  let pipe: ReturnType<typeof transport> | undefined
  let provider: ReturnType<typeof fixtureServers> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let terminal: Row | undefined
  let sessionId: string | undefined
  let delivered: Row | undefined
  const errors: string[] = []
  try {
    let argv: string[]
    if (surface === 'sdk') {
      const sdk = selectedSdk()
      const { filename, definition } = researcher()
      const serialized = path.join(out, 'researcher-web.json')
      jsonFile(serialized, definition)
      jsonFile(path.join(out, 'installed.json'), { ...sdk, entry: await fileIdentity(sdk.entry), manifest: await fileIdentity(sdk.manifest),
        researcherCatalog: await fileIdentity(filename), serializedAgent: await fileIdentity(serialized) })
      argv = [process.execPath, '--no-env-file', '--no-install', 'run', script, '--sdk-worker', sdk.entry, serialized]
    } else {
      const cli = await elf('OPENBUFF_B33_CLI')
      jsonFile(path.join(out, 'installed.json'), { ...cli, version: version(cli.path) })
      // The CLI's explicit output contract requests a final result frame; it
      // leaves actual research fields and citation grounding to the agent.
      if (surface === 'cli') {
        const schema = path.join(scratch, 'output-schema.json')
        jsonFile(schema, { type: 'object', required: ['questions', 'sources', 'skippedQuestions'], properties: {
          questions: { type: 'array', items: { type: 'object' } }, sources: { type: 'array', items: { type: 'object' } },
          skippedQuestions: { type: 'array', items: { type: 'string' } },
        } })
        argv = [cli.path, 'run', '--agent', agent, '--json', '--timeout', String(timeoutMs / 1000), '--output-schema', schema, '-p', prompt]
      } else argv = [cli.path, 'serve', '--stdio', '--agent', agent]
    }
    provider = fixtureServers(out, monitor.sample)
    const route = { defaultModel: `fixture/${model}`, indexing: { enabled: false }, autoFileChangeHooks: false,
      providers: { fixture: {
        type: 'openai-compatible', baseURL: provider.baseURL, models: [model],
        compatibility: { supportsTools: true, includeUsage: false },
        defaultCapabilities: { input: { image: true }, context: { windowTokens: 32_000 } },
      } },
    }
    jsonFile(config, route)
    jsonFile(path.join(out, 'provider-config.json'), route)
    pipe = transport(argv, project, env, out, surface === 'acp')
    assert(pipe.child.pid !== undefined, `${surface}: installed executable failed to start`)
    monitor.attach(pipe.child.pid)
    timer = setInterval(monitor.sample, 100)
    if (surface === 'acp') {
      const hello = await pipe.rpc('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'openbuff-b33-fixture', version: '1' } })
      assert.equal(hello.protocolVersion, 1)
      const session = await pipe.rpc('session/new', { cwd: project, mcpServers: [] })
      assert(typeof session.sessionId === 'string' && session.sessionId.length > 0)
      sessionId = session.sessionId
      terminal = await pipe.rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] })
    } else {
      const exit = await pipe.closed
      assert.equal(exit.exitCode, 0, `${surface}: installed process ${JSON.stringify(exit)}; see stderr.log`)
    }
    provider.check()
    delivered = checkClient(surface, pipe.frames, terminal, sessionId, tmp, out, provider)
  } catch (error) {
    if (provider?.failure()) errors.push(provider.failure()!)
    errors.push(errorText(error))
  } finally {
    // Observe browser cleanup before ending the ACP server. A killed server
    // must not be credited for normal per-turn cleanup.
    if (!terminal && surface === 'acp') pipe?.halt()
    const cleanup = await monitor.cleanup()
    clearInterval(timer)
    const launched = await monitor.observed()
    jsonFile(path.join(out, 'processes.json'), { launched, cleanup })
    try {
      const browser = only(launched.filter((row) => row.role === 'chrome'), 'Did not observe exactly one real Chrome leader')
      const daemon = only(launched.filter((row) => row.role === 'daemon'), 'Did not observe exactly one real agent-browser daemon')
      assert.equal(browser.sha256, chrome.sha256, 'Running Chrome did not match CHROME_PATH; select the engine ELF, not a distro wrapper')
      assert.equal(daemon.sha256, native.sha256, 'Running daemon did not match the pinned agent-browser bytes')
      assert.equal(browser.work, daemon.work)
      assert.notEqual(browser.group, daemon.group)
      for (const row of [browser, daemon]) {
        assert.equal(row.cwd, project)
        assert.equal(row.netns, host.netns)
        assert.equal(row.environment.home, row.work)
        assert.equal(row.environment.canaryPresent, false)
        assert.equal(row.environment.providerKeyPresent, false)
      }
      assert.equal(daemon.environment.noWebMcp, '1')
      assert.equal(daemon.environment.noVersionCheck, '1')
      assert.equal(daemon.environment.socketDirectory, daemon.work)
      assert(!browser.argv.some((arg) => /^--(?:no-sandbox|disable-setuid-sandbox)(?:=|$)/.test(arg)), 'Chrome sandbox was disabled')
      assert(browser.argv.some((arg) => /^--proxy-server=http:\/\/127\.0\.0\.1:\d+$/.test(arg)), 'Chrome did not use the run-local egress proxy')
      assert(browser.argv.includes('--proxy-bypass-list=<-loopback>'))
      assert.deepEqual(cleanup.living, [], 'Browser/consumer descendants survived normal settlement')
      assert.deepEqual(cleanup.productRemoved, cleanup.work, 'Browser work directory survived normal settlement')
    } catch (error) { errors.push(errorText(error)) }
    provider?.close()
    if (pipe) {
      if (surface === 'acp' && terminal) {
        pipe.child.stdin.end()
        if (!await Promise.race([pipe.closed.then(() => true), Bun.sleep(1000).then(() => false)])) pipe.child.kill('SIGTERM')
      }
      const receipt = await pipe.receipt()
      if (receipt.failure || receipt.expired || receipt.forced) errors.push(`Transport did not settle cleanly: ${JSON.stringify(receipt)}`)
      jsonFile(path.join(out, 'invocation.json'), receipt)
    }
    fs.rmSync(scratch, { recursive: true, force: true })
    jsonFile(path.join(out, 'result.json'), {
      surface, passed: errors.length === 0, errors, delivered, terminal,
      policy: { requestedBackend: 'auto with explicit browser actions', requestedBrowser: 'read-only',
        observedDenial: delivered?.statuses?.denied, productChromeArguments: launched.find((item) => item.role === 'chrome')?.argv },
      scratchRemoved: !exists(scratch),
    })
  }
  if (errors.length) console.error(`${surface}: ${errors[0]} (evidence: ${out})`)
  else console.log(`${surface}: installed browser proof passed (${out})`)
  return { surface, passed: errors.length === 0, evidence: out }
}

async function main() {
  if (process.argv[2] === '--sdk-worker') {
    assert(process.getuid?.() && procLink('/proc/self/ns/net') !== procLink('/proc/1/ns/net'))
    await sdkWorker(process.argv[3]!, process.argv[4]!)
    return
  }
  const args = options()
  if (!process.env.B33_OUTSIDE_NETNS) return enterNamespace(args)
  const host = namespace()
  const [bun, native, chrome] = await Promise.all([fileIdentity(process.execPath), elf('OPENBUFF_AGENT_BROWSER_PATH'), elf('CHROME_PATH')])
  assert.equal(native.sha256, browserPin, 'Expected the checksum-locked native agent-browser 0.41.2')
  const manifest = args.manifest && await fileIdentity(args.manifest)
  if (manifest) {
    const declared = readJson(manifest.path).tools?.bun
    if (declared?.expectedVersion) assert.equal(Bun.version, declared.expectedVersion)
    if (declared?.expectedSha256ByHost?.['linux-x64']) assert.equal(bun.sha256, declared.expectedSha256ByHost['linux-x64'])
  }
  const nativeVersion = version(native.path)
  assert.equal(nativeVersion.stdout, 'agent-browser 0.41.2')
  jsonFile(path.join(args.evidence, 'toolchain.json'), {
    fixture: await fileIdentity(script), manifest, host, bun: { ...bun, version: Bun.version },
    native: { ...native, version: nativeVersion }, chrome: { ...chrome, version: version(chrome.path) },
    unshare: { ...await fileIdentity('/usr/bin/unshare'), version: version('/usr/bin/unshare') },
  })
  const results = []
  if (!args.preflight) for (const surface of args.cells) results.push(await runCell(surface, args.evidence, host, native, chrome))
  const passed = results.length > 0 && results.every((result) => result.passed)
  jsonFile(path.join(args.evidence, 'result.json'), {
    passed, preflightOnly: args.preflight, cells: results,
    basis: 'Loopback-only HTTP docs and scripted chat-completions SSE; no model, hosted-provider, mocked browser, or release acceptance credit.',
    expected: { requestedUrl: `${origin}/start`, finalUrl, title, excerpt: article, textSha256: sourceHash, sourceId },
  })
  if (!args.preflight && !passed) process.exitCode = 1
}

await main().catch((error) => {
  console.error(errorText(error))
  process.exitCode = 1
})
