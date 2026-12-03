import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import {
  RepositoryAuthorityClient,
  RepositoryAuthorityRefusal,
  RepositoryAuthorityUnavailable,
  type AuthorityIdentity,
} from '../../../sdk/src/services/repository-authority-client'
import { WorkspaceMutationBroker } from '../../../sdk/src/services/workspace-mutation-broker'

/**
 * M22-CORE: two real clients against the real `openbuff-native daemon`.
 *
 * The TS client and production SDK broker enroll against the daemon before
 * cutover. The second client exercises native writes. An unaware external writer
 * (plain fs) is deliberately outside the fence and must surface as an observed
 * basis conflict. Nothing here imports legacy transactions or child state
 * (M22-TXN / M22-CHILD).
 */

const sha = (data: string | Uint8Array) =>
  createHash('sha256').update(data).digest('hex')
const shaFile = (file: string) => sha(fs.readFileSync(file))
const label = (text: string) => `sha256:${sha(text)}`
const repo = path.resolve(import.meta.dir, '../../..')

async function refusal(
  expected: string,
  action: Promise<unknown>,
): Promise<RepositoryAuthorityRefusal> {
  try {
    await action
  } catch (error) {
    assert(
      error instanceof RepositoryAuthorityRefusal,
      `expected refusal ${expected}, got ${String(error)}`,
    )
    assert.equal(error.code, expected, error.message)
    return error
  }
  assert.fail(`expected refusal ${expected}, but the request succeeded`)
}

async function unavailable(action: Promise<unknown>): Promise<void> {
  try {
    await action
  } catch (error) {
    assert(
      error instanceof RepositoryAuthorityUnavailable,
      `expected authority-unavailable, got ${String(error)}`,
    )
    assert.equal(error.code, 'authority-unavailable')
    return
  }
  assert.fail('expected authority-unavailable, but the request succeeded')
}

interface Daemon {
  child: ChildProcess
  ready: Record<string, unknown>
  socket: string
}

function startDaemon(
  binary: string,
  root: string,
  stateDir: string,
  socket: string,
): Promise<Daemon> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      binary,
      ['daemon', '--root', root, '--state-dir', stateDir, '--socket', socket],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin' } },
    )
    let out = ''
    const timer = setTimeout(
      () => reject(new Error(`daemon not ready: ${out}`)),
      10_000,
    )
    child.stdout!.setEncoding('utf8')
    child.stdout!.on('data', (chunk: string) => {
      out += chunk
      const newline = out.indexOf('\n')
      if (newline < 0) return
      clearTimeout(timer)
      try {
        const ready = JSON.parse(out.slice(0, newline))
        if (ready.ok === true && ready.ready === true) {
          resolve({ child, ready, socket })
        } else {
          reject(new Error(`daemon refused: ${out}`))
        }
      } catch (error) {
        reject(error)
      }
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`daemon exited ${code} before ready: ${out}`))
    })
  })
}

function exitOf(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(child.exitCode)
      return
    }
    child.once('exit', (code) => resolve(code))
  })
}

async function killDaemon(daemon: Daemon): Promise<void> {
  const exited = exitOf(daemon.child)
  daemon.child.kill('SIGKILL')
  await exited
}

function runToCompletion(
  binary: string,
  args: string[],
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin' },
    })
    let stdout = ''
    child.stdout!.setEncoding('utf8')
    child.stdout!.on('data', (chunk: string) => (stdout += chunk))
    child.once('error', reject)
    child.once('exit', (code) => resolve({ code, stdout }))
  })
}

/** A request on a connection that never negotiated `hello`. */
function rawBeforeHello(socketPath: string): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath)
    let buffer = ''
    socket.setEncoding('utf8')
    socket.once('error', reject)
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      socket.destroy()
      resolve(JSON.parse(buffer.slice(0, newline)))
    })
    socket.write(JSON.stringify({ op: 'status' }) + '\n')
  })
}

const identity = (
  attempt: string,
  action = `action-${attempt}`,
): AuthorityIdentity => ({
  sessionId: 'session-1',
  runId: 'run-1',
  turnId: 'turn-1',
  taskId: 'task-1',
  actionId: action,
  attemptId: attempt,
})

async function main(args: string[]) {
  const flag = (name: string) => {
    const index = args.indexOf(name)
    assert(index >= 0 && args[index + 1], `Missing ${name}`)
    return args[index + 1]!
  }
  assert.equal(args.length, 8, 'Usage: --manifest --native-binary --milestone --evidence-dir')
  const milestone = flag('--milestone')
  assert(['M22-CORE', 'M22-TXN', 'M22-CHILD'].includes(milestone), 'select one M22 milestone')
  const manifestPath = path.resolve(flag('--manifest'))
  const binary = fs.realpathSync(path.resolve(flag('--native-binary')))
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const host = `${process.platform}-${process.arch}`
  const bun = fs.realpathSync(process.execPath)
  assert.equal(manifest.schemaVersion, 1)
  assert.equal(manifest.type, 'body-bootstrap-selection')
  assert.equal(Bun.version, manifest.tools.bun.expectedVersion)
  assert.equal(shaFile(bun), manifest.tools.bun.expectedSha256ByHost[host])
  assert.notEqual(process.platform, 'win32', 'This fixture verifies POSIX SIGKILL')

  const evidenceDir = path.resolve(flag('--evidence-dir'))
  fs.mkdirSync(evidenceDir, { mode: 0o700 })
  if (milestone !== 'M22-CORE') {
    const pattern = milestone === 'M22-TXN'
      ? 'publishes one native SDK transaction|imports an unresolved SDK transaction|legacy.*recovery'
      : 'moves detached child journal outcomes|holds the TS epoch|transfers cancellation|two live managed writers'
    const started = Date.now()
    const test = Bun.spawn([bun, '--no-env-file', '--no-install', 'test',
      'sdk/src/__tests__/run-mutation-dispatch.test.ts',
      'sdk/src/__tests__/worktree-allocation-authority.test.ts', '--test-name-pattern', pattern], {
      cwd: repo,
      env: { ...process.env, OPENBUFF_TEST_AUTHORITY_BINARY: binary },
      stderr: 'pipe', stdout: 'pipe',
    })
    const [output, error, exitCode] = await Promise.all([
      new Response(test.stdout).text(), new Response(test.stderr).text(), test.exited,
    ])
    fs.writeFileSync(path.join(evidenceDir, 'tests.log'), output + error, { mode: 0o600 })
    assert.equal(exitCode, 0, `See ${evidenceDir}/tests.log`)
    fs.writeFileSync(path.join(evidenceDir, 'receipt.json'), JSON.stringify({
      milestone, accepted: false, nativeBinarySha256: shaFile(binary), manifestSha256: shaFile(manifestPath),
      bunSha256: shaFile(bun), testPattern: pattern, testLogSha256: sha(output + error),
      durationMs: Date.now() - started,
    }, null, 2), { mode: 0o600 })
    console.log(JSON.stringify({ ok: true, milestone, evidenceDir }))
    return
  }
  const workspace = path.join(fs.realpathSync(evidenceDir), 'workspace')
  const stateDir = path.join(fs.realpathSync(evidenceDir), 'state')
  fs.mkdirSync(workspace, { mode: 0o700 })
  fs.mkdirSync(stateDir, { mode: 0o700 })
  // Unix socket paths are short; keep the socket out of the evidence tree.
  const socketDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-m22-'))
  const socket = path.join(socketDir, 'authority.sock')
  const observations: Record<string, unknown> = {}
  const daemons: Daemon[] = []
  const clients: RepositoryAuthorityClient[] = []
  const track = <T extends RepositoryAuthorityClient>(client: T) => {
    clients.push(client)
    return client
  }

  const sourceInputs = [
    'test/fixtures/body/daemon-two-client.ts',
    'sdk/src/services/repository-authority-client.ts',
    'sdk/src/services/workspace-mutation-broker.ts',
    'rust/crates/openbuff-native/src/authority/mod.rs',
    'rust/crates/openbuff-native/src/authority/server.rs',
    'rust/crates/openbuff-native/src/authority/tests.rs',
    'rust/crates/openbuff-native/src/lib.rs',
    'rust/crates/openbuff-native/src/main.rs',
  ]

  try {
    // ---- 1. fresh TS-backend repository --------------------------------------
    let daemon = await startDaemon(binary, workspace, stateDir, socket)
    daemons.push(daemon)
    assert.equal(daemon.ready.epoch, 1)
    assert.equal(daemon.ready.phase, 'ts-active')

    // Version-0 and an unsupported protocol are typed refusals, never fallbacks.
    for (const protocol of [0, 2]) {
      await refusal(
        'version-refused',
        RepositoryAuthorityClient.connect({ socketPath: socket, protocol }),
      )
    }
    const unnegotiated = await rawBeforeHello(socket)
    assert.equal(unnegotiated.error, 'hello-required')

    const connectedTs = await RepositoryAuthorityClient.connect({ socketPath: socket })
    const connectedNative = await RepositoryAuthorityClient.connect({ socketPath: socket })
    const broker = await WorkspaceMutationBroker.create({
      cwd: workspace, stateDir: path.join(evidenceDir, 'sdk-broker-state'), repositoryAuthoritySocket: socket,
    })
    await broker.createExclusive(path.join(workspace, 'sdk-writer.txt'), 'enrolled SDK writer\n')
    assert.equal(fs.readFileSync(path.join(workspace, 'sdk-writer.txt'), 'utf8'), 'enrolled SDK writer\n')
    const tsClient = track(connectedTs.client)
    const nativeClient = track(connectedNative.client)
    assert.equal(connectedTs.record.backend, 'ts')
    assert.equal(connectedTs.record.epoch, 1)
    assert.equal(connectedTs.record.protocol, 1)
    assert.equal(connectedTs.record.storeSchema, 1)

    // Common identity issuer: both clients derive the same ticket for the same
    // tuple, and a re-minted attempt id is refused.
    const tsTicket = await tsClient.register(identity('attempt-ts'))
    const nativeTicket = await nativeClient.register(identity('attempt-native'))
    assert.notEqual(tsTicket.ticket, nativeTicket.ticket)
    const adopted = await nativeClient.register(identity('attempt-ts'))
    assert.equal(adopted.ticket, tsTicket.ticket)
    assert.equal(adopted.adopted, true)
    await refusal(
      'identity-remint',
      nativeClient.register(identity('attempt-ts', 'a-different-action')),
    )

    // No mutation is admitted before native activation.
    await refusal(
      'not-native-active',
      nativeClient.commit({
        epoch: 1,
        ticket: nativeTicket.ticket,
        scope: 'early.txt',
        generation: 1,
        content: 'too early',
        basis: null,
      }),
    )
    assert.equal(fs.existsSync(path.join(workspace, 'early.txt')), false)

    // ---- 2. a stale live TS-backend holder blocks cutover ---------------------
    await tsClient.enrollTsWriter('ts-holder-1', 'transition-aware ts backend', 60_000)
    let markAdmitted!: () => void
    let continueOperation!: () => void
    const admitted = new Promise<void>(resolve => { markAdmitted = resolve })
    const barrier = new Promise<void>(resolve => { continueOperation = resolve })
    const sdkWriter = broker.withRepositoryWriter(async () => {
      markAdmitted()
      await barrier
      await broker.createExclusive(path.join(workspace, 'drained-sdk-writer.txt'), 'admitted before quiescence\n')
    })
    void sdkWriter.catch(() => {})
    await Promise.race([admitted, sdkWriter])
    const quiesced = await nativeClient.quiesce()
    assert.equal(quiesced.phase, 'ts-quiescing')
    assert((await nativeClient.status()).enrollments.some(holder => holder.label === 'sdk-mutation-broker'))
    await refusal('quiescing', broker.createExclusive(path.join(workspace, 'late-sdk-writer.txt'), 'must be refused\n'))
    assert.equal(fs.existsSync(path.join(workspace, 'late-sdk-writer.txt')), false)
    const renewed = await tsClient.renewTsWriter(1, 'ts-holder-1', 60_000)
    assert.equal(renewed.epoch, 1)
    await refusal('stale-epoch', tsClient.renewTsWriter(2, 'ts-holder-1', 60_000))
    await refusal('enrollment-not-live', tsClient.renewTsWriter(1, 'unknown-holder', 60_000))
    observations.enrollmentRenewal = renewed
    await refusal(
      'quiescing',
      tsClient.enrollTsWriter('ts-holder-2', 'late writer', 60_000),
    )
    const legacyClean = { unresolvedTransactions: 0, childState: 0 }
    const blocked = await refusal(
      'holders-block-cutover',
      nativeClient.activate(1, legacyClean),
    )
    observations.holderBlocksCutover = blocked.detail
    continueOperation()
    await sdkWriter
    assert.equal(fs.readFileSync(path.join(workspace, 'drained-sdk-writer.txt'), 'utf8'), 'admitted before quiescence\n')
    await refusal(
      'populated-namespace',
      nativeClient.activate(1, { unresolvedTransactions: 1, childState: 0 }),
    )
    await refusal(
      'populated-namespace',
      nativeClient.activate(1, { unresolvedTransactions: 0, childState: 2 }),
    )
    await refusal('stale-epoch', nativeClient.activate(99, legacyClean))
    assert.equal((await nativeClient.status()).epoch, 1)
    assert.equal((await nativeClient.status()).phase, 'ts-quiescing')

    // The holder drains; only then does the epoch move.
    assert.equal((await tsClient.releaseTsWriter('ts-holder-1')).released, true)
    const activated = await nativeClient.activate(1, legacyClean)
    assert.equal(activated.epoch, 2)
    const afterActivation = await tsClient.status()
    assert.equal(afterActivation.backend, 'native')
    assert.equal(afterActivation.phase, 'native-active')
    assert.equal(afterActivation.epoch, 2)
    await refusal('not-ts-active', broker.createExclusive(path.join(workspace, 'late-sdk-writer.txt'), 'must be refused\n'))
    await refusal('stale-ticket', nativeClient.leaseAcquire(2, nativeTicket.ticket, 'src/shared.txt', 60_000))
    assert.equal((await tsClient.register(identity('attempt-ts'))).ticket, tsTicket.ticket)
    assert.equal((await nativeClient.register(identity('attempt-native'))).ticket, nativeTicket.ticket)
    await refusal('already-active', nativeClient.activate(2, legacyClean))
    await refusal(
      'not-ts-active',
      tsClient.enrollTsWriter('ts-holder-3', 'post-cutover writer', 60_000),
    )
    await refusal('post-activation-no-rollback', nativeClient.abandonQuiesce())
    observations.activation = { from: 1, to: 2, phase: afterActivation.phase }

    // ---- 3. fenced commit between two clients --------------------------------
    const scope = 'src/shared.txt'
    await refusal(
      'stale-epoch',
      nativeClient.commit({
        epoch: 1,
        ticket: nativeTicket.ticket,
        scope,
        generation: 1,
        content: 'stale epoch',
        basis: null,
      }),
    )
    await refusal(
      'unknown-ticket',
      nativeClient.commit({
        epoch: 2,
        ticket: 'tkt_not_registered',
        scope,
        generation: 1,
        content: 'forged',
        basis: null,
      }),
    )
    await refusal(
      'bad-scope',
      nativeClient.leaseAcquire(2, nativeTicket.ticket, '../escape.txt', 30_000),
    )

    const leaseA = await tsClient.leaseAcquire(2, tsTicket.ticket, scope, 60_000)
    assert.equal(leaseA.generation, 1)
    const held = await refusal(
      'lease-held',
      nativeClient.leaseAcquire(2, nativeTicket.ticket, scope, 60_000),
    )
    assert.equal((held.detail as { generation: number }).generation, 1)
    await refusal(
      'not-lease-holder',
      nativeClient.commit({
        epoch: 2,
        ticket: nativeTicket.ticket,
        scope,
        generation: 1,
        content: 'unfenced',
        basis: null,
      }),
    )
    assert.equal(fs.existsSync(path.join(workspace, scope)), false)

    const first = await tsClient.commit({
      epoch: 2,
      ticket: tsTicket.ticket,
      scope,
      generation: 1,
      content: 'one\n',
      basis: null,
    })
    assert.equal(first.afterHash, label('one\n'))
    assert.equal(fs.readFileSync(path.join(workspace, scope), 'utf8'), 'one\n')
    const second = await tsClient.commit({
      epoch: 2,
      ticket: tsTicket.ticket,
      scope,
      generation: 1,
      content: 'two\n',
      basis: first.afterHash,
    })
    assert.equal(fs.readFileSync(path.join(workspace, scope), 'utf8'), 'two\n')

    // An unaware external writer is outside the fence. It cannot be prevented,
    // only observed: the next fenced commit sees a basis conflict, writes
    // nothing, and the foreign bytes stay.
    fs.writeFileSync(path.join(workspace, scope), 'foreign bytes\n')
    const conflict = await refusal(
      'basis-conflict',
      tsClient.commit({
        epoch: 2,
        ticket: tsTicket.ticket,
        scope,
        generation: 1,
        content: 'three\n',
        basis: second.afterHash,
      }),
    )
    const conflictDetail = conflict.detail as {
      basis: string
      observed: string
    }
    assert.equal(conflictDetail.basis, second.afterHash)
    assert.equal(conflictDetail.observed, label('foreign bytes\n'))
    assert.equal(
      fs.readFileSync(path.join(workspace, scope), 'utf8'),
      'foreign bytes\n',
    )
    observations.externalWriter = {
      fenced: false,
      observedAsBasisConflict: true,
      basis: conflictDetail.basis,
      observed: conflictDetail.observed,
    }

    // Lease takeover fences the previous generation.
    await tsClient.leaseRelease(2, tsTicket.ticket, scope, 1)
    const leaseB = await nativeClient.leaseAcquire(2, nativeTicket.ticket, scope, 60_000)
    assert.equal(leaseB.generation, 2)
    await refusal(
      'stale-generation',
      tsClient.commit({
        epoch: 2,
        ticket: tsTicket.ticket,
        scope,
        generation: 1,
        content: 'zombie\n',
        basis: label('foreign bytes\n'),
      }),
    )
    const adoptedForeign = await nativeClient.commit({
      epoch: 2,
      ticket: nativeTicket.ticket,
      scope,
      generation: 2,
      content: 'native\n',
      basis: label('foreign bytes\n'),
    })
    assert.equal(fs.readFileSync(path.join(workspace, scope), 'utf8'), 'native\n')

    // Competing state directories also contend on the physical root.
    const alternateState = path.join(evidenceDir, 'alternate-state')
    for (const attemptedState of [stateDir, alternateState]) {
      const rival = await runToCompletion(binary, [
        'daemon',
        '--root',
        workspace,
        '--state-dir',
        attemptedState,
        '--socket',
        path.join(socketDir, 'rival.sock'),
      ])
      assert.equal(rival.code, 3)
      assert(rival.stdout.includes('authority-already-held'), rival.stdout)
    }
    assert.equal(fs.existsSync(alternateState), false)

    const journalBefore = (await nativeClient.journal(0, 500)).entries
    const kinds = journalBefore.map((entry) => entry.kind)
    for (const kind of ['quiesce', 'activate', 'lease-acquire', 'intent', 'committed', 'conflict']) {
      assert(kinds.includes(kind), `journal is missing ${kind}: ${kinds.join(',')}`)
    }
    observations.journalKinds = kinds

    // ---- 4. daemon outage: typed, no TS fallback -------------------------------
    await killDaemon(daemon)
    await unavailable(nativeClient.status())
    await unavailable(
      nativeClient.commit({
        epoch: 2,
        ticket: nativeTicket.ticket,
        scope,
        generation: 2,
        content: 'during outage\n',
        basis: adoptedForeign.afterHash,
      }),
    )
    assert.equal(nativeClient.connected, false)
    await unavailable(RepositoryAuthorityClient.connect({ socketPath: socket, timeoutMs: 1000 }))
    // The outage selected no other backend: the file is exactly as last committed.
    assert.equal(fs.readFileSync(path.join(workspace, scope), 'utf8'), 'native\n')
    observations.outage = {
      code: 'authority-unavailable',
      fallbackBackendSelected: false,
      fileUnchanged: true,
    }

    // ---- 5. restart recovers epoch, identities and fence ---------------------
    daemon = await startDaemon(binary, workspace, stateDir, socket)
    daemons.push(daemon)
    assert.equal(daemon.ready.epoch, 2)
    assert.equal(daemon.ready.phase, 'native-active')
    const reconnected = await RepositoryAuthorityClient.connect({ socketPath: socket })
    const restarted = track(reconnected.client)
    assert.equal(reconnected.record.epoch, 2)
    assert.equal(reconnected.record.backend, 'native')
    const readopted = await restarted.register(identity('attempt-native'))
    assert.equal(readopted.ticket, nativeTicket.ticket)
    assert.equal(readopted.adopted, true)
    const status = await restarted.status()
    assert.equal(status.unresolvedIntents, 0)
    assert(status.tickets >= 2)
    // The lease survived the restart; the stale generation is still fenced.
    await refusal(
      'stale-generation',
      restarted.commit({
        epoch: 2,
        ticket: tsTicket.ticket,
        scope,
        generation: 1,
        content: 'zombie\n',
        basis: adoptedForeign.afterHash,
      }),
    )
    const resumed = await restarted.commit({
      epoch: 2,
      ticket: nativeTicket.ticket,
      scope,
      generation: 2,
      content: 'after restart\n',
      basis: adoptedForeign.afterHash,
    })
    assert.equal(resumed.afterHash, label('after restart\n'))
    await refusal('post-activation-no-rollback', restarted.abandonQuiesce())
    await refusal(
      'not-ts-active',
      restarted.enrollTsWriter('ts-holder-4', 'revived ts writer', 60_000),
    )
    const journalAfter = (await restarted.journal(0, 500)).entries
    assert(journalAfter.length > journalBefore.length)
    assert.deepEqual(
      journalAfter.slice(0, journalBefore.length).map((entry) => entry.seq),
      journalBefore.map((entry) => entry.seq),
    )
    observations.restart = {
      epoch: status.epoch,
      phase: status.phase,
      ticketsRetained: status.tickets,
      noRollback: true,
    }

    // ---- receipt --------------------------------------------------------------
    const receipt = {
      schemaVersion: 1,
      type: 'body-daemon-two-client',
      milestone: 'M22-CORE',
      // Not formally accepted: no ledger or registry status is changed here.
      accepted: false,
      host,
      bunVersion: Bun.version,
      bunSha256: shaFile(bun),
      manifestSha256: shaFile(manifestPath),
      nativeBinarySha256: shaFile(binary),
      sourceSha256: Object.fromEntries(
        sourceInputs.map((name) => [name, shaFile(path.join(repo, name))]),
      ),
      repositoryRecord: {
        backend: status.backend,
        epoch: status.epoch,
        phase: status.phase,
        protocol: status.protocol,
        storeSchema: status.storeSchema,
        namespace: status.namespace,
      },
      observations,
      notProven: [
        'M22-TXN legacy transaction import',
        'M22-CHILD legacy child-state import',
        'wiring into the production SDK/CLI broker, index or snapshot writers',
      ],
    }
    fs.writeFileSync(
      path.join(evidenceDir, 'receipt.json'),
      JSON.stringify(receipt, null, 2) + '\n',
      { flag: 'wx', mode: 0o600 },
    )
    console.log(JSON.stringify({ ok: true, milestone: 'M22-CORE', evidenceDir }))
  } finally {
    for (const client of clients) client.close()
    for (const daemon of daemons) {
      if (daemon.child.exitCode === null && daemon.child.signalCode === null) {
        await killDaemon(daemon)
      }
    }
    fs.rmSync(socketDir, { recursive: true, force: true })
  }
}

await main(process.argv.slice(2))
