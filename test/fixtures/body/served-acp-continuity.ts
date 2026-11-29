/** B17: actual processes, authenticated Unix sockets, and an owned local provider. */
import assert from 'node:assert/strict'
import {
  appendFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { connect } from 'node:net'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable, Writable } from 'node:stream'

import { ClientSideConnection, PROTOCOL_VERSION, ndJsonStream } from '@agentclientprotocol/sdk'
import type { Client } from '@agentclientprotocol/sdk'

import { AcpRemoteBackend } from '../../../sdk/src/client/acp-client'
import type { AcpCoordinationOwnerRecord } from '../../../sdk/src/client/acp-client'
import { OpenbuffClient } from '../../../sdk/src/client'
import { runServe } from '../../../sdk/src/serve/serve'
import { openServedConversationStore } from '../../../sdk/src/serve/conversation-store'
import { AcpSessionData } from '../../../sdk/src/services/acp/session-data'
import { COORDINATION_INIT_META, ownerProofMeta, readOwnerProof } from '../../../sdk/src/services/acp/coordination'
import { CoordinationHost } from '../../../sdk/src/services/coordination-session'
import { createRunJournal } from '@codebuff/agent-runtime/util/run-journal'
import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'

const token = 'owned fixture token'
const model = 'fixture/local'
const agent: AgentDefinition = { id: 'b17-wire', displayName: 'B17 wire fixture', model, toolNames: [] }
const quiet = { debug() {}, info() {}, warn() {}, error() {} }
const save = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value, null, 2)+'\n', { mode: 0o600, flag: 'wx' })
const load = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
type Config = { project: string; socketPath: string; history: string; provider: string; observations: string; journal: string }

function startWorker(configFile: string) {
  const c = load(configFile) as Config
  const journal = createRunJournal({ path: c.journal })
  const client = new OpenbuffClient({
    cwd: c.project, agentDefinitions: [agent], projectFiles: {}, knowledgeFiles: {}, repositoryIntelligence: false,
    logger: quiet, harnessStateDir: join(c.project, 'harness'), runTimeoutMs: 15_000,
    hostConfiguration: { environment: { PATH: '/usr/bin:/bin', DO_NOT_TRACK: '1', OPENBUFF_TELEMETRY: '0' },
      platform: process.platform, invocationCwd: c.project, projectRoot: c.project,
      home: { kind: 'none' }, globals: { kind: 'disabled' },
      selection: { kind: 'explicit', path: c.provider, required: true },
      trust: { ancestorConfig: false, projectReadableRoots: false },
    },
  })
  runServe({
    client: { run: async (options) => {
      const result = await client.run({ ...options, journalWriter: journal })
      appendFileSync(c.observations, JSON.stringify({ pid: process.pid, prompt: options.prompt,
        runId: result.sessionState?.mainAgentState.runId, signalAborted: options.signal?.aborted === true,
        termination: result.runOutcome?.termination })+'\n', { mode: 0o600 })
      return result
    } },
    sessionData: new AcpSessionData(), projectRoot: c.project, agentId: agent.id, logger: quiet,
    transport: { kind: 'socket', token, socketPath: c.socketPath },
    openCoordinationHost: () => new CoordinationHost({ path: join(c.project, 'coordination.json') }),
    openConversationStore: () => openServedConversationStore(c.history),
  })
  process.stdout.write(`READY ${process.pid}\n`)
}

async function until<T>(label: string, observe: () => T | undefined): Promise<T> {
  const limit = performance.now() + 12_000
  while (performance.now() < limit) {
    const observed = observe()
    if (observed !== undefined) return observed
    await Bun.sleep(10)
  }
  throw new Error(`Timed out observing ${label}`)
}

function peer(path: string, key: string = token) {
  const socket: Socket = connect(path)
  // The stream holds this error too; avoid an unhandled raw socket event.
  socket.on('error', () => {})
  socket.write(JSON.stringify({ type: 'openbuff.serve.auth', token: key })+'\n')
  const stream = ndJsonStream(Writable.toWeb(socket) as WritableStream<Uint8Array>, Readable.toWeb(socket) as ReadableStream<Uint8Array>)
  const client: Client = { sessionUpdate: async () => {}, requestPermission: async () => { throw new Error('No permissions are needed in this fixture') } }
  return { socket, connection: new ClientSideConnection(() => client, stream) }
}

async function failure(operation: Promise<unknown>) {
  try { await operation } catch (error) {
    const record = error as Error & { code?: number; data?: unknown }
    return { message: record.message, code: record.code, data: record.data }
  }
  throw new Error('Expected the operation to refuse')
}

async function verifyCli(binary: string, c: Config, output: string, rows: () => any[], requests: string[]) {
  const cli = realpathSync(binary)
  assert(statSync(cli).isFile())
  const empty = join(c.project, 'empty-provider-home')
  mkdirSync(empty, { mode: 0o700 })
  const cwd = c.project
  const env = {
    PATH: '/usr/bin:/bin', HOME: empty, OPENBUFF_CONFIG_DIR: empty, XDG_CONFIG_HOME: empty,
    XDG_RUNTIME_DIR: empty, DO_NOT_TRACK: '1', OPENBUFF_TELEMETRY: '0', TERM: 'xterm-256color', LANG: 'C.UTF-8',
    TMPDIR: tmpdir(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  }
  const git = Bun.spawnSync(['/usr/bin/git', 'init', '-q', cwd], { cwd, env })
  assert.equal(git.exitCode, 0, git.stderr.toString())
  const probe = Bun.spawnSync([cli, '--help'], { cwd, env })
  assert.equal(probe.exitCode, 0, probe.stderr.toString())
  const session = `ob-b17-${process.pid}`
  const tmux = (...args: string[]) => Bun.spawnSync(['/usr/bin/tmux', '-L', session, '-f', '/dev/null', ...args], { cwd, env })
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
  const argv = [cli, '--cwd', cwd, '--attach', '--serve-socket', c.socketPath, '--serve-token', token, 'ATTACHED-CLIENT-EMPTY-CONFIG']
  const n = requests.length
  let screen = ''
  let opened = false
  try {
    const launched = tmux('new-session', '-d', '-x', '128', '-y', '38', '-s', 'b17', '-c', cwd, `exec ${argv.map(quote).join(' ')}`)
    assert.equal(launched.exitCode,0,launched.stderr.toString())
    await until('mounted CLI attached reply', () => {
      screen = tmux('capture-pane', '-t', 'b17', '-p', '-J', '-S', '-140').stdout.toString()
      if (!opened && screen.includes('Open (Ctrl+Enter)')) {
        // tmux's ordinary C-Enter encoding can be plain Return. Feed the
        // same extended key sequence a supporting terminal sends.
        const open = tmux('send-keys', '-t', 'b17', '-l', '\x1b[13;5u')
        assert.equal(open.exitCode, 0, open.stderr.toString())
        opened = true
      }
      if (requests.length === n+1 && screen.includes(`B17-ANSWER-${n+1}`)) return true
    })
    assert.equal(requests.length,n+1)
    assert(requests[n]!.includes('ATTACHED-CLIENT-EMPTY-CONFIG'))
  } finally {
    writeFileSync(join(output,'cli-attach-pane.txt'),screen,{mode:0o600,flag:'wx'})
    save(join(output,'cli-attach-observations.json'), { before: n, after: requests.length, runs: rows(), lastProviderRequests: requests.slice(n) })
    tmux('kill-server')
  }
  const row = rows().find(value => value.prompt === 'TURN-B-REQUEST')
  assert(row?.runId)
  const journal = createRunJournal({path:c.journal})
  try {
    const modelEvents = journal.events(row.runId).filter(e => e.eventType==='llm_response')
    assert(modelEvents.some(e => (e.payload as {fullResponse?:unknown})?.fullResponse === 'B17-ANSWER-2'))
    // Compatibility control appended by the fixture, not credited as model output.
    journal.append(row.runId,{eventType:'llm_response',stepNumber:99,payload:{text:'B17-LEGACY-RECORDED-ANSWER'}})
    await journal.forceFlush()
    const before = journal.events(row.runId)
    const beforeRequests = requests.length
    const replayConfig = dirname(dirname(dirname(c.journal)))
    const replay = Bun.spawnSync([cli,'replay',row.runId,'--json'],{cwd,env:{...env,OPENBUFF_CONFIG_DIR:replayConfig}})
    writeFileSync(join(output,'cli-replay.ndjson'),replay.stdout,{mode:0o600,flag:'wx'})
    assert.equal(replay.exitCode,0,replay.stderr.toString())
    const text = replay.stdout.toString().trim().split('\n').map(line=>JSON.parse(line)).filter(event=>event.type==='text').map(event=>event.text)
    assert.deepEqual(text,['B17-ANSWER-2','B17-LEGACY-RECORDED-ANSWER'])
    assert.equal(requests.length,beforeRequests)
    assert.deepEqual(journal.events(row.runId),before)
    return { attachProviderRequests:1, attachedReplyVisible:true, localProviderConfiguration:'none', replayRunId:row.runId, assistantText:text, replayProviderRequests:0, replayJournalUnchanged:true }
  } finally { await journal.close() }
}

async function check(output: string) {
  mkdirSync(output, { mode: 0o700 })
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'b17-wire-')))
  const c: Config = { project, socketPath: join(project, 'acp.sock'), history: join(project, 'history'),
    provider: join(project, 'providers.json'), observations: join(project, 'runs.jsonl'),
    journal: join(project, 'replay-config', 'state', 'harness', 'run-journal.db') }
  mkdirSync(c.history, { mode: 0o700 })
  mkdirSync(dirname(c.journal), { mode: 0o700, recursive: true })
  const requests: string[] = []
  const processes: Bun.Subprocess[] = []
  const sockets: Socket[] = []
  const clients: AcpRemoteBackend[] = []
  let disconnects = 0
  const provider = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    assert.equal(new URL(request.url).pathname, '/v1/chat/completions')
    const body = await request.text()
    requests.push(body)
    const reply = body.includes('TURN-A-CONSTRAINT') && requests.length === 1 ? 'TURN-A-ASSISTANT' : `B17-ANSWER-${requests.length}`
    const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({ id: 'b17', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
    if (body.includes('KEEP-LIVE-ORIGINAL')) {
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(chunk({ role: 'assistant', content: 'LIVE-PARTIAL' }, null))) },
        cancel() { disconnects++ },
      }), { headers: { 'content-type': 'text/event-stream' } })
    }
    return new Response(chunk({ role: 'assistant', content: reply }, null)+chunk({}, 'stop')+'data: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
  } })
  save(c.provider, { defaultModel: model, providers: { fixture: { type: 'openai-compatible', models: ['local'], baseURL: `http://127.0.0.1:${provider.port}/v1` } } })
  const config = join(project, 'fixture.json'); save(config,c)
  const rows = () => {
    try { return readFileSync(c.observations, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error }
  }
  const launch = async (name: string) => {
    const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', 'run', import.meta.path, '--worker', config], {
      cwd: project, env: { PATH: '/usr/bin:/bin', HOME: project, TMPDIR: tmpdir(), OPENBUFF_TELEMETRY: '0', DO_NOT_TRACK: '1' },
      stdout: 'pipe', stderr: 'pipe', stdin: 'ignore',
    })
    processes.push(child)
    const logs = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    void logs.then(([stdout, stderr]) => { save(join(output, name+'.json'), { pid: child.pid, stdout, stderr, exitCode: child.exitCode, signal: child.signalCode }) })
    // Wait for a genuine recorded listener identity; the lock is committed
    // before the worker's connection callbacks can run.
    await until('a bound listener', () => {
      if (child.exitCode !== null) throw new Error(`${name} exited before listening`)
      try { if (readFileSync(c.socketPath+'.lock','utf8').includes('\nsocket ')) return true } catch {}
    })
    return { child, logs }
  }
  const connectPeer = async () => {
    const p = peer(c.socketPath); sockets.push(p.socket)
    await p.connection.initialize({ protocolVersion: PROTOCOL_VERSION, _meta: COORDINATION_INIT_META })
    return p
  }
  const begin = async (p: Awaited<ReturnType<typeof connectPeer>>) => {
    const session = await p.connection.newSession({ cwd: project, mcpServers: [] })
    const proof = readOwnerProof(session._meta); assert(proof, 'expected a real server-minted possession proof')
    return { sessionId: session.sessionId, proof }
  }
  const bind = (p: Awaited<ReturnType<typeof connectPeer>>, record: AcpCoordinationOwnerRecord) =>
    p.connection.loadSession({ sessionId: record.sessionId, cwd: project, mcpServers: [], _meta: ownerProofMeta(record.proof) })
  const prompt = (p: Awaited<ReturnType<typeof connectPeer>>, sessionId: string, text: string) =>
    p.connection.prompt({ sessionId, prompt: [{ type: 'text', text }] })
  try {
    const first = await launch('daemon-one')
    const p = await connectPeer()
    const record = await begin(p)
    assert.equal((await prompt(p, record.sessionId, 'TURN-A-CONSTRAINT')).stopReason, 'end_turn')
    assert.equal(requests.length, 1)
    const original = lstatSync(c.socketPath, { bigint: true })
    first.child.kill('SIGKILL'); await first.child.exited; await first.logs
    assert.equal(first.child.signalCode, 'SIGKILL')
    p.socket.destroy()

    // Remove no socket or lock here: the next actual server must recover it.
    // Wait for the new PID's successful bind, not just a stale marker.
    const second = await launch('daemon-two')
    await until('replacement socket identity', () => {
      try {
        const s = lstatSync(c.socketPath, { bigint: true })
        if (s.ino !== original.ino || s.ctimeNs !== original.ctimeNs) {
          if (readFileSync(c.socketPath+'.lock','utf8').includes(`socket ${s.dev}:${s.ino}:${s.ctimeNs}\n`)) return true
        }
      } catch {}
    })
    assert.notEqual(first.child.pid, second.child.pid)
    let owner = record
    const backend = new AcpRemoteBackend({ kind: 'socket', socketPath: c.socketPath, token,
      coordinationOwnerStore: () => ({ key: 'fixture', read: () => owner, save: (value) => { owner = value } }),
    })
    clients.push(backend)
    const attached = new OpenbuffClient({ cwd: project, backend, logger: quiet,
      hostConfiguration: { environment: {}, platform: process.platform, invocationCwd: project, projectRoot: project,
        home: { kind: 'none' }, globals: { kind: 'disabled' }, selection: { kind: 'none' },
        trust: { ancestorConfig: false, projectReadableRoots: false } },
    })
    await backend.prepareSession({ cwd: project })
    assert.equal(requests.length, 1, 'handshake/load never dispatches inference')
    assert.equal(backend.currentSessionId, record.sessionId)
    const b = await attached.run({ agent: agent.id, prompt: 'TURN-B-REQUEST' })
    assert.equal(b.runOutcome?.termination, 'completed', JSON.stringify(b.output))
    assert.equal(requests.length, 2)
    assert(requests[1]!.includes('TURN-A-CONSTRAINT') && requests[1]!.includes('TURN-A-ASSISTANT') && requests[1]!.includes('TURN-B-REQUEST'))
    await backend.close()

    const live = await connectPeer(); await bind(live,record)
    const abandoned = prompt(live, record.sessionId, 'KEEP-LIVE-ORIGINAL').catch(() => undefined)
    await until('the admitted live model request', () => requests.length === 3 ? true : undefined)
    live.socket.destroy(); await abandoned
    const successor = await connectPeer(); await bind(successor,record)
    const busy = await failure(prompt(successor,record.sessionId,'SECOND-PROMPT-MUST-NOT-DISPATCH'))
    assert.match(busy.message,/in (progress|flight)|already running|active/i)
    assert.equal(requests.length,3)
    assert(!rows().some(row => row.prompt==='KEEP-LIVE-ORIGINAL'), 'disconnect did not settle the live turn')
    await successor.connection.cancel({ sessionId: record.sessionId })
    const cancelled = await until('original controller settlement', () => rows().find(row => row.prompt==='KEEP-LIVE-ORIGINAL'))
    assert.equal(cancelled.signalAborted,true); assert.equal(cancelled.termination,'cancelled')
    assert.equal((await prompt(successor,record.sessionId,'AFTER-ORIGINAL-SETTLED')).stopReason, 'end_turn')
    assert.equal(requests.length, 4)
    // Use a separate authorized session so the prior history never needs to
    // readmit the interrupted prompt while checking store failures.
    const other = await begin(successor)
    const file = readdirSync(c.history).map(name => join(c.history,name)).find(path => {
      try { return load(path).binding?.sessionId === other.sessionId } catch { return false }
    })
    assert(file, 'registered served conversation produced a durable record')
    unlinkSync(file)
    const missing = await failure(bind(successor,other))
    writeFileSync(file,'invalid fixture bytes\n',{mode:0o600,flag:'wx'})
    const corrupt = await failure(bind(successor,other))
    assert.deepEqual(missing.data, { 'openbuff.dev': { code: 'served_conversation_missing' } })
    assert.deepEqual(corrupt.data, { 'openbuff.dev': { code: 'served_conversation_corrupt' } })
    writeFileSync(file, Buffer.alloc(2 * 1024 * 1024 + 32 * 1024 + 1))
    const oversized = await failure(bind(successor,other))
    assert.deepEqual(oversized.data, { 'openbuff.dev': { code: 'served_conversation_corrupt' } })
    const wrongToken = new AcpRemoteBackend({kind:'socket', socketPath:c.socketPath, token:'not the owned fixture token'})
    const unavailable = new AcpRemoteBackend({kind:'socket', socketPath:join(project,'missing.sock'), token})
    const wrongRoot = new AcpRemoteBackend({kind:'socket', socketPath:c.socketPath, token})
    clients.push(wrongToken,unavailable,wrongRoot)
    const authFailure = await failure(wrongToken.prepareSession({cwd:project}))
    const transportFailure = await failure(unavailable.prepareSession({cwd:project}))
    const serverReadiness = await failure(wrongRoot.prepareSession({cwd:dirname(project)}))
    assert.match(authFailure.message,/server status and serve token/i)
    assert.match(transportFailure.message,/connect|ENOENT|socket/i)
    assert.match(serverReadiness.message,/inside the server project root/i)
    assert.equal(requests.length,4,'readiness failures must not submit a turn')
    const installedCli = process.env.OPENBUFF_B17_CLI
      ? await verifyCli(process.env.OPENBUFF_B17_CLI,c,output,rows,requests)
      : undefined
    const evidence = { root: project, sessionId: record.sessionId, priorPid:first.child.pid, resumedPid:second.child.pid,
      requests: requests.length, actualProviderRequests:requests, runs:rows(), busy, cancelled, disconnects, missing, corrupt,
      failures:{authentication:authFailure,transport:transportFailure,serverReadiness,oversized}, installedCli,
      remoteClientLocalConfiguration:'none', providerFixture:'owned loopback HTTP only', passed:true }
    save(join(output,'result.json'),evidence)
    console.log(JSON.stringify({passed:true, sessionId:record.sessionId, pids:[first.child.pid,second.child.pid],requests:requests.length,
      originalCancellation:cancelled, busy, missing, corrupt }))
  } finally {
    for (const client of clients) await client.close()
    for (const socket of sockets) socket.destroy()
    for (const child of processes) {
      if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL')
      await child.exited
    }
    provider.stop(true)
    rmSync(project,{recursive:true,force:true})
  }
}

const [mode,path] = process.argv.slice(2)
assert(path,'Choose an owned fixture spec or a new evidence directory.')
if (mode==='--worker') startWorker(path)
else {
  assert.equal(mode,'--evidence')
  // Refuse an unbounded or public-network fixture route. Only the local
  // provider created in check() can be inserted into the worker config.
  await check(path)
}
