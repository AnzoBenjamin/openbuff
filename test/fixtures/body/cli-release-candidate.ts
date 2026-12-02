import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  createReadStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { networkInterfaces } from 'node:os'
import { basename, join } from 'node:path'

// Linux x64 only. Takes the archive produced by cli-release-build.yml, not
// cli/bin or a PATH lookup. Needs only installed Bun, bubblewrap and userland
// (GNU tar, git, sh). No checkout, node_modules or home mounted in the worker.
// Usage: bun --no-env-file --no-install test/fixtures/body/cli-release-candidate.ts <archive> <version>
const worker = '--isolated-worker'
const source = 'src/candidate.ts'
const before = 'export const candidate = 1\n'
const after = 'export const candidate = 2\n'
const prompt = `Change ${source} to export candidate = 2. Keep all other files unchanged.`
const unroutedEditor = 'unmapped-candidate/editor'
const editorBrief = [
  '## Requirements', '- Change candidate from 1 to 2.',
  '## Target files', `- ${source}`,
  '## Constraints/non-goals', '- Do not change other files or run validation.',
  '## Patterns', '- Keep the exported constant.',
  '## Risks', '- Do not change the public name or file shape.',
].join('\n')
const caseId = 'candidate-export-equals-2'
// Run a fixed read-only comparison, not an arbitrary shell script that the
// strict headless policy would legitimately refuse without approval.
const hookCommand = `grep -Fx -- '${after.trimEnd()}' ${source}`
// First-run DB, telemetry, and CLI diagnostics are allowed; any other
// untracked path fails the scope check.
const allowedRuntimeFiles = new Set([
  '.openbuff/memory/memory-v2.sqlite',
  '.openbuff/memory/memory-v2.sqlite-shm',
  '.openbuff/memory/memory-v2.sqlite-wal',
  '.openbuff/memory/task-memory.json',
  '.openbuff/telemetry/base2-gate.jsonl',
  'debug/cli.jsonl',
])
const finalText = 'The candidate edit was verified.'
const runDeadlineSeconds = 75
const cases = ['validated', 'no-hooks', 'missing-child-route'] as const
type Scenario = (typeof cases)[number]
type Json = Record<string, unknown>
type Reply = { text: string } | { tool: string; input: Json }
type Event = {
  type: string
  agentId?: string
  agentType?: string
  toolName?: string
  toolCallId?: string
  spawnToolCallId?: string
  output?: { type: string; value?: unknown }[]
  runOutcome?: { termination: string; cause?: { message?: string } }
  gateVerification?: { validation: string; review: string; workRemaining: boolean }
  message?: string
  text?: string
  scope?: string
  model?: string
}

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
async function hashFile(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

function assertLinuxX64() {
  assert.equal(process.platform, 'linux', 'The exact archive fixture is Linux only')
  assert.equal(process.arch, 'x64', 'The exact archive fixture is x64 only')
}

function launch(archive: string, version: string) {
  const filename = basename(archive)
  assert(/^(?:openbuff|codecane)-linux-x64\.tar\.gz$/.test(filename), 'Select the Linux x64 release tarball')
  assert(lstatSync(archive).isFile(), 'Select a regular release archive (not a symlink)')
  const input = realpathSync(archive)
  const result = spawnSync('/usr/bin/bwrap', [
    '--unshare-user', '--unshare-net', '--unshare-pid', '--die-with-parent', '--new-session',
    '--clearenv', '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin',
    '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
    '--ro-bind', '/etc/passwd', '/etc/passwd', '--ro-bind', '/etc/group', '/etc/group',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--chdir', '/tmp',
    '--ro-bind', process.execPath, '/fixture/bun',
    '--ro-bind', import.meta.path, '/fixture/cli-release-candidate.ts',
    '--ro-bind', input, `/fixture/${filename}`,
    '--', '/fixture/bun', '--no-env-file', '--no-install', '/fixture/cli-release-candidate.ts',
    worker, readlinkSync('/proc/self/ns/net'), `/fixture/${filename}`, version,
  ], { env: {}, stdio: ['ignore', 'inherit', 'inherit'] })
  if (result.error) throw new Error('The smoke requires working /usr/bin/bwrap and Linux namespaces', { cause: result.error })
  assert.equal(result.status, 0, `Isolated CLI smoke failed (${result.signal ?? result.status})`)
}

function readNetworkProof(parentNetns: string) {
  const netns = readlinkSync('/proc/self/ns/net')
  assert(/^net:\[\d+\]$/.test(parentNetns))
  assert.notEqual(netns, parentNetns, 'Refusing to start the CLI in the caller network namespace')
  const interfaces = readFileSync('/proc/net/dev', 'utf8').trim().split('\n').slice(2)
    .map((line) => line.split(':')[0]?.trim())
  assert.deepEqual(interfaces, ['lo'], 'Non-loopback interface present')
  assert(networkInterfaces().lo?.some(({ address }) => address === '127.0.0.1'), 'IPv4 loopback is down')
  // Bun supplies PWD itself when execve receives an empty environment.
  const { PWD, ...inherited } = process.env
  assert(PWD === undefined || PWD === '/tmp')
  assert.deepEqual(Object.keys(inherited), [], 'The worker must not inherit the caller environment')
  return { namespace: netns, interfaces }
}

function command(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeout = 30_000) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = execFile(file, args, {
      cwd, env, encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') {
        reject(new Error(`${basename(file)} ${args[0]}: ${error.message}\n${stderr.slice(-4000)}`, { cause: error }))
        return
      }
      resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr })
    })
    child.stdin?.end()
  })
}

async function checked(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const result = await command(file, args, cwd, env)
  assert.equal(result.code, 0, `${basename(file)} ${args.join(' ')}\n${result.stderr.slice(-4000)}`)
  return result.stdout
}

function fixtureEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    TMPDIR: '/tmp', OPENBUFF_CONFIG_DIR: join(home, 'openbuff'), LANG: 'C.UTF-8',
    TERM: 'dumb', NO_COLOR: '1', OPENBUFF_TELEMETRY: '0', DO_NOT_TRACK: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  }
}

function object(value: unknown): Json {
  assert(value && typeof value === 'object' && !Array.isArray(value), 'Expected a JSON object')
  return value as Json
}

async function extract(archive: string, destination: string, binaryName: string, env: NodeJS.ProcessEnv) {
  const tar = (args: string[]) => checked('/usr/bin/tar', args, destination, env)
  const members = (await tar(['-tzf', archive])).trimEnd().split('\n')
  const asset = /^(?:tree-sitter(?:-[a-z0-9-]+)?\.wasm|tree-sitter-manifest\.json|tree-sitter-queries\/[a-z0-9_-]+\.scm)$/
  assert(members.every((name) => name === binaryName || asset.test(name)), 'Unexpected archive member')
  assert.equal(new Set(members).size, members.length, 'Duplicate archive member')
  const listing = (await tar(['-tvzf', archive])).trimEnd().split('\n')
  assert(listing.length === members.length && listing.every((line) => line.startsWith('-')), 'Archive members must be regular files')
  await tar(['-xzf', archive, '--no-same-owner', '--no-same-permissions'])
  const manifest = object(JSON.parse(readFileSync(join(destination, 'tree-sitter-manifest.json'), 'utf8')))
  const files = object(manifest.files)
  const queries = object(manifest.queries)
  assert.equal(manifest.schemaVersion, 1)
  assert('tree-sitter.wasm' in files && Object.keys(files).length > 1 && Object.keys(queries).length > 0)
  const assets = [...Object.entries(files), ...Object.entries(queries).map(([path, hash]) => [`tree-sitter-queries/${path}`, hash] as const)]
  assert.deepEqual([...members].sort(), [binaryName, 'tree-sitter-manifest.json', ...assets.map(([name]) => name)].sort(), 'Actual members do not match packaged manifest')
  for (const [name, hash] of assets) {
    assert.equal(await hashFile(join(destination, name)), hash, `Invalid archive member ${name}`)
  }
  const binary = join(destination, binaryName)
  const header = await Bun.file(binary).slice(0, 20).arrayBuffer()
  assert.equal(Buffer.from(header).subarray(0, 6).toString('hex'), '7f454c460201', 'Not a 64-bit little-endian ELF')
  assert.equal(new DataView(header).getUint16(18, true), 0x3e, 'Not a Linux x64 candidate')
  return { binary, fileCount: members.length }
}

function stream(model: string, id: number, reply: Reply) {
  const chunk = (delta: Json, finish_reason: string | null, usage?: Json) =>
    `data: ${JSON.stringify({
      id: `chatcmpl-candidate-${id}`, object: 'chat.completion.chunk', model, created: 0,
      choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}),
    })}\n\n`
  const delta = 'tool' in reply ? { tool_calls: [{ index: 0, type: 'function', id: `candidate-tool-${id}`,
    function: { name: reply.tool, arguments: JSON.stringify(reply.input) },
  }] } : { content: reply.text }
  return new Response(chunk({ role: 'assistant', ...delta }, null) +
    chunk({}, 'tool' in reply ? 'tool_calls' : 'stop', { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 }) +
    'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
}

function scriptReply(scenario: Scenario, model: string, step: number, messages: Json[]): Reply {
  const context = JSON.stringify(messages.filter(({ role }) => role === 'user'))
  const toolEvidence = JSON.stringify(messages.filter(({ role }) => role === 'tool'))
  if (model === 'root') {
    if (step === 0) {
      assert(context.includes(prompt))
      return { tool: 'spawn_agents', input: { agents: [{ agent_type: 'editor', prompt: editorBrief }] } }
    }
    if (scenario === 'missing-child-route' && step <= 3) {
      assert(toolEvidence.includes(unroutedEditor), 'Root did not receive the failed editor route result')
      return { text: 'The editor route is unavailable; no edits were made.' }
    }
    if (scenario === 'missing-child-route') throw new Error('The route refusal did not settle')
    if (/reviewer gate passed with LOOKS_GOOD for pending files:/i.test(context)) {
      return { text: scenario === 'validated' ? finalText : 'No validation hooks ran.' }
    }
    if (step <= 3) return { text: 'Awaiting the validation and reviewer gate.' }
  }
  assert.notEqual(scenario, 'missing-child-route', 'A child should not reach the provider with an unresolved editor route')
  if (model === 'editor') {
    if (step === 0) return { tool: 'read_files', input: { paths: [source] } }
    if (step === 1) {
      assert(toolEvidence.includes(before.trim()), 'Editor did not observe the preimage')
      return { tool: 'edit_transaction', input: { edits: [{
        type: 'str_replace', path: source, replacements: [{ oldString: before.trim(), newString: after.trim() }],
      }] } }
    }
    if (step === 2) return { text: 'Scoped edit completed.' }
  }
  if (model === 'review-triage' && step === 0) {
    return { tool: 'set_output', input: { schemaVersion: 1, family: 'review-impact', assessed: [], recommendations: [] } }
  }
  if (model === 'code-reviewer') {
    const fingerprint = context.match(/Snapshot fingerprint \(echo exactly\): (v3:[a-f0-9]{64})/)?.[1]
    assert(fingerprint && context.includes(digest(after)), 'Reviewer did not receive the scope fingerprint and postimage hash')
    if (step === 0) return { tool: 'read_files', input: { paths: [source] } }
    if (step === 1) {
      assert(toolEvidence.includes(after.trim()), 'Reviewer did not read the final bytes')
      return { tool: 'set_output', input: {
        schemaVersion: 1, family: 'reviewer', verdict: 'LOOKS_GOOD', snapshotFingerprint: fingerprint,
        reviewedFiles: [source], findings: [], coverage: 'covered',
        dimensions: { correctness: 'pass', security: 'pass', tests: 'pass', apiCompatibility: 'pass', performance: 'pass' },
        requirementCoverage: [{ requirement: prompt, status: 'satisfied', evidence: [`Read ${source}.`] }],
      } }
    }
  }
  throw new Error(`Unexpected ${scenario} inference: ${model} step ${step}`)
}

async function headless(binary: string, root: string, name: Scenario) {
  const cwd = join(root, name)
  const home = join(root, `${name}-home`)
  mkdirSync(join(cwd, 'src'), { recursive: true })
  mkdirSync(home, { mode: 0o700 })
  const env = fixtureEnv(home)
  const requests: string[] = []
  const faults: string[] = []
  const models = ['root', 'editor', 'review-triage', 'code-reviewer']
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      try {
        assert.equal(req.method, 'POST')
        assert.equal(new URL(req.url).pathname, '/v1/chat/completions')
        for (const header of ['authorization', 'proxy-authorization', 'x-api-key', 'cookie']) assert(!req.headers.has(header), `Unexpected ${header} header`)
        const body = object(await req.json())
        assert(typeof body.model === 'string' && models.includes(body.model), `Unexpected provider route ${String(body.model)}`)
        assert.equal(body.stream, true)
        assert(Array.isArray(body.messages))
        const model = body.model
        const step = requests.filter((entry) => entry === model).length
        requests.push(model)
        const reply = scriptReply(name, model, step, body.messages.map(object))
        if ('tool' in reply) {
          assert(Array.isArray(body.tools) && body.tools.some((entry: { function?: { name?: string } }) => entry.function?.name === reply.tool),
            `${model} did not advertise ${reply.tool}`)
        }
        return stream(model, requests.length, reply)
      } catch (error) {
        faults.push(String(error))
        return Response.json({ error: { message: 'Unexpected candidate fixture request' } }, { status: 400 })
      }
    },
  })
  try {
    writeFileSync(join(cwd, source), before)
    writeFileSync(join(cwd, 'openbuff.json'), JSON.stringify({
      defaultModel: 'fixture/root', indexing: { enabled: false }, autoFileChangeHooks: false,
      providers: { fixture: { type: 'openai-compatible', baseURL: `http://127.0.0.1:${server.port}/v1`, models } },
      agents: {
        editor: name === 'missing-child-route' ? unroutedEditor : 'fixture/editor',
        'code-reviewer': 'fixture/code-reviewer', 'review-triage': 'fixture/review-triage',
      },
      ...(name === 'no-hooks' ? {} : { fileChangeHooks: [
        { name: caseId, command: hookCommand, filePattern: source, timeoutSeconds: 5 },
      ] }),
    }))
    const git = (...args: string[]) => checked('/usr/bin/git', args, cwd, env)
    await git('init', '-q', '--template=')
    await git('add', '--', source, 'openbuff.json')
    await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'fixture baseline')

    // Trust only this owned project. Strict mode with stdin closed proves
    // routine scoped work needs neither allow-all nor interactive approval.
    const result = await command(binary, ['run', '--json', '--require-gate', '--trust-project-agents',
      '--approval-mode', 'strict', '--timeout', String(runDeadlineSeconds), '-p', prompt],
      cwd, env, (runDeadlineSeconds + 15) * 1000)
    const diagnosis = `${name}: ${requests.join(', ')}\n${result.stderr.slice(-4000)}\n${result.stdout.slice(-7500)}`
    assert.deepEqual(faults, [], diagnosis)
    const events = result.stdout.trim().split('\n').map((line) => JSON.parse(line) as Event)
    assert(events.some(({ type, scope, agentId, model }) =>
      type === 'usage' && scope === 'root' && agentId === 'base2' && model === 'fixture/root'), diagnosis)
    const finish = events.findLast(({ type }) => type === 'finish')
    const failure = events.at(-1)
    const results = events.filter(({ type }) => type === 'tool_result')
    const value = (event?: Event) => event?.output?.find(({ type }) => type === 'json')?.value
    const edits = results.filter(({ toolName }) => toolName === 'edit_transaction')
    const hooks = results.filter(({ toolName }) => toolName === 'run_file_change_hooks')
    const starts = events.filter(({ type }) => type === 'subagent_start')
    const finishOf = (agentId: string) => events.find((event) => event.type === 'subagent_finish' && event.agentId === agentId)
    const editor = starts.find(({ agentType }) => agentType === 'editor')
    assert(editor?.agentId && editor.spawnToolCallId, diagnosis)
    const editorJoin = results.find(({ toolCallId }) => toolCallId === editor.spawnToolCallId)
    assert.equal(editorJoin?.toolName, 'spawn_agents', diagnosis)
    const editorFinish = finishOf(editor.agentId)
    let mutationReceiptId: string | undefined
    let reviewerId: string | undefined
    let validation: { status: string; caseId?: string; exitCode?: number } | undefined
    if (name === 'missing-child-route') {
      assert.equal(result.code, 1, diagnosis)
      assert.equal(finish?.runOutcome?.termination, 'completed', diagnosis)
      assert.equal(failure?.type, 'error', diagnosis)
      assert.match(failure.message ?? '', /--require-gate: no fresh completed change gate/, diagnosis)
      assert(requests.length >= 2 && requests.every((model) => model === 'root'), diagnosis)
      assert.equal(starts.length, 1, diagnosis)
      assert.equal(editorFinish?.runOutcome?.termination, 'failed', diagnosis)
      assert(editorFinish.runOutcome.cause?.message?.includes(unroutedEditor), diagnosis)
      assert(JSON.stringify(value(editorJoin)).includes(unroutedEditor), diagnosis)
      assert.equal(edits.length + hooks.length, 0, diagnosis)
      assert.equal(readFileSync(join(cwd, source), 'utf8'), before)
      assert.equal(await git('diff', '--name-only', 'HEAD'), '')
    } else {
      assert.equal(editorFinish?.runOutcome?.termination, 'completed', diagnosis)
      assert.equal(edits.length, 1, diagnosis)
      const edit = edits[0]!
      const mutation = object(value(edit))
      const receipt = object(mutation.authorityReceipt)
      assert.equal(edit.agentId, editor.agentId)
      assert.equal(mutation.outcome, 'applied')
      assert(typeof mutation.receiptId === 'string' && mutation.receiptId.length > 0)
      assert.equal(receipt.receiptId, mutation.receiptId)
      assert.equal(receipt.callId, edit.toolCallId)
      assert.equal(receipt.status, 'committed')
      assert.deepEqual(receipt.finalHashes, { [source]: `sha256:${digest(after)}` })
      mutationReceiptId = mutation.receiptId
      const joined = (value(editorJoin) as { agentReceipt?: Json }[] | undefined)?.[0]?.agentReceipt
      assert.equal(joined?.agentId, editor.agentId, diagnosis)
      assert(Array.isArray(joined.changedFiles), diagnosis)
      assert.deepEqual(joined.changedFiles.map(({ path, mutationReceiptId: id }) => [path, id]),
        [[source, mutationReceiptId]], diagnosis)
      assert.equal(readFileSync(join(cwd, source), 'utf8'), after)
      assert.equal(await git('diff', '--name-only', 'HEAD'), `${source}\n`)
      assert.equal(requests.filter((model) => model === 'editor').length, 3, diagnosis)
      assert.equal(hooks.length, 1, diagnosis)
      const hook = (value(hooks[0]) as Json[] | undefined)?.[0]
      assert(hook, diagnosis)
      if (name === 'validated') {
        assert.equal(result.code, 0, diagnosis)
        assert.equal(finish?.runOutcome?.termination, 'completed', diagnosis)
        assert.equal(hook.hookName, caseId)
        assert.equal(hook.exitCode, 0)
        assert(typeof hook.stdout === 'string' && hook.stdout.trimEnd() === after.trimEnd())
        const reviewer = events.find(({ type, agentType }) => type === 'subagent_start' && agentType === 'code-reviewer')
        assert(reviewer?.agentId && reviewer.agentId !== editor.agentId, diagnosis)
        assert.equal(finishOf(reviewer.agentId)?.runOutcome?.termination, 'completed', diagnosis)
        assert.equal(requests.filter((model) => model === 'code-reviewer').length, 2, diagnosis)
        assert(events.filter(({ type }) => type === 'text').map(({ text }) => text).join('').includes(finalText), diagnosis)
        reviewerId = reviewer.agentId
        validation = { status: 'passed', caseId, exitCode: 0 }
      } else {
        assert.equal(result.code, 1, diagnosis)
        assert.equal(finish?.runOutcome?.termination, 'completed', diagnosis)
        assert.equal(hook.validationStatus, 'no_hooks_configured', diagnosis)
        assert.equal(failure?.type, 'error', diagnosis)
        assert.match(failure.message ?? '', /--require-gate: no fresh completed change gate/, diagnosis)
        assert.equal(failure.gateVerification?.validation, 'skipped', diagnosis)
        assert.equal(failure.gateVerification?.review, 'passed', diagnosis)
        validation = { status: 'no_hooks_configured' }
      }
    }
    const untracked = (await git('ls-files', '--others', '--exclude-standard')).trimEnd().split('\n').filter(Boolean)
    assert.deepEqual(untracked.filter((path) => !allowedRuntimeFiles.has(path)), [], 'Unexpected workspace writes')
    return { case: name, exitCode: result.code, termination: finish?.runOutcome?.termination,
      requests, mutationReceiptId, reviewerId, validation, runtimeFiles: untracked,
      postimageSha256: await hashFile(join(cwd, source)) }
  } finally {
    server.stop(true)
  }
}

async function runIsolated(parentNetns: string, archive: string, version: string) {
  const network = readNetworkProof(parentNetns)
  const root = mkdtempSync('/tmp/cli-release-candidate-')
  try {
    const destination = join(root, 'extracted')
    const home = join(root, 'smoke-home')
    mkdirSync(destination)
    mkdirSync(home, { mode: 0o700 })
    const env = fixtureEnv(home)
    const binaryName = basename(archive).split('-linux-x64.tar.gz')[0]!
    const archiveSha256 = await hashFile(archive)
    const { binary, fileCount } = await extract(archive, destination, binaryName, env)
    const binarySha256 = await hashFile(binary)
    console.error(`Linux x64 candidate ${basename(archive)} sha256=${archiveSha256}; ${binaryName} sha256=${binarySha256}`)
    // Pin the same help contract as binary-entry-fast-path and e2e-cli.test.ts.
    const invoke = (args: string[]) => checked(binary, args, destination, env)
    const help = await invoke(['--help'])
    for (const marker of ['Usage: openbuff', 'Commands:', '--agent']) assert(help.includes(marker), `Missing --help marker: ${marker}`)
    assert(!help.includes('Using environment:'))
    assert.equal((await invoke(['--version'])).trim(), version)
    const parsing = (await invoke(['--smoke-code-map'])).trim()
    assert.match(parsing, /code-map smoke ok \(symbols=[1-9]\d* calls=[1-9]\d* imports=[1-9]\d* queries=([1-9]\d*)\/\1\)/)
    const results = []
    const failed: Scenario[] = []
    for (const candidateCase of cases) {
      try {
        results.push(await headless(binary, root, candidateCase))
      } catch (error) {
        failed.push(candidateCase)
        console.error(`${candidateCase} failed:`, error)
      }
    }
    assert.equal(await hashFile(binary), binarySha256, 'Extracted candidate changed during testing')
    assert.equal(await hashFile(archive), archiveSha256, 'Release archive changed during testing')
    console.log(JSON.stringify({
      platform: 'linux-x64', archive: basename(archive), archiveSha256, binary: binaryName, binarySha256,
      archiveMembers: fileCount, version, network, checks: { help: 'passed', codeMap: parsing },
      headless: { selected: cases.length, executed: results.length + failed.length, skipped: 0, results, failed },
      scope: 'Exact extracted archive, packaged code map and narrow Base2 edit/validation/review controls only',
    }, null, 2))
    assert.deepEqual(failed, [], 'Headless candidate acceptance failed')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

assertLinuxX64()
const args = process.argv.slice(2)
if (args[0] === worker) {
  const [, namespace, archive, version] = args
  assert(args.length === 4 && namespace && archive && version)
  await runIsolated(namespace, archive, version)
} else {
  const [archive, version] = args
  assert(args.length === 2 && archive && version, 'Supply <openbuff|codecane>-linux-x64.tar.gz and expected version')
  launch(archive, version)
}
