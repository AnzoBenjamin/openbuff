import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const tmux = Bun.which('tmux')
const terminalTest = test.skipIf(process.platform !== 'linux' || !tmux)

terminalTest('an explicit local Lead starts, inspects, pauses and cancels exact managed workers in tmux', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ob-managed-')))
  const cwd = join(root, 'project')
  const profile = join(root, 'profile')
  const home = join(root, 'home')
  const runtime = join(root, 'run')
  const providerPath = join(root, 'provider.json')
  const socket = join(root, 'tmux.sock')
  const entry = resolve(import.meta.dir, '../index.tsx')
  const pane = 'workers:0.0'
  const ledgerPath = join(profile, 'state', 'workspace-workers', 'workspace-workers.json')
  const calls: string[] = []
  const keep = Promise.withResolvers<void>()
  const afterGuide = Promise.withResolvers<void>()
  const secondGate = Promise.withResolvers<void>()
  const leadWorker = Promise.withResolvers<void>()
  const afterLeadReceipt = Promise.withResolvers<void>()
  const captures: Array<{ label: string; contents: string }> = []
  let observedGuide = false
  let leadSawReceipt = false
  let leadStep = 0
  let leadTrace: string | undefined
  const provider = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const input = await request.text()
    const marker = ['LEAD_DELEGATE', 'WORKER_HOLD', 'WORKER_SECOND', 'WORKER_REASSIGNED', 'WORKER_FROM_LEAD'].find((text) => input.includes(text)) ?? 'unexpected'
    calls.push(marker)
    const event = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({ id: 'worker-fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
    let name = 'end_turn'
    let args: object = {}
    if (marker === 'WORKER_HOLD') {
      if (calls.filter((value) => value === marker).length === 1) {
        await keep.promise
        name = 'read_files'; args = { paths: ['fixture.txt'] }
      } else {
        observedGuide = input.includes('GUIDANCE_ONLY_A')
        await afterGuide.promise
      }
    } else if (marker === 'WORKER_SECOND') {
      await secondGate.promise
    } else if (marker === 'LEAD_DELEGATE') {
      leadStep++
      if (leadStep === 1) {
        const state = JSON.parse(readFileSync(ledgerPath, 'utf8')) as { grants: Array<{ id: string }> }
        name = 'agent_inbox'; args = { op: 'managed-task', managedTask: { action: 'delegate', grantId: state.grants[0]!.id,
          requestId: 'fixture-lead-delegate', agentId: 'base2', budgetUsdMicros: 50_000_000, prompt: 'WORKER_FROM_LEAD' } }
      } else if (leadStep === 2) {
        const row = reservations()[3]
        if (row) { name = 'agent_inbox'; args = { op: 'managed-task', managedTask: { action: 'wait', sessionId: row.sessionId, timeoutSeconds: 8 } } }
      } else {
        leadSawReceipt ||= input.includes(reservations()[3]?.sessionId ?? 'no-worker') && input.includes('completed')
        if (leadStep === 3) {
          const data = JSON.parse(input) as { messages?: Array<{ role?: string; content?: unknown }> }
          leadTrace = JSON.stringify(data.messages?.filter(({ role, content }) => role === 'tool' || JSON.stringify(content ?? '').includes('fixture-lead-delegate'))).slice(-7000)
        }
        // Park the root's provider call after it sees the joined receipt.
        // Explicitly stop that turn before measuring UI-only navigation.
        await afterLeadReceipt.promise
        name = 'task_completed'
      }
    } else if (marker === 'WORKER_FROM_LEAD') {
      await leadWorker.promise
    }
    const done = { tool_calls: [{ index: 0, id: `end-${calls.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }
    return new Response(event({ role: 'assistant', content: `${marker} receipt.` }, null) + event(done, null) + event({}, 'tool_calls') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } })
  } })
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: home, XDG_RUNTIME_DIR: runtime,
    OPENBUFF_CONFIG_DIR: profile, OPENBUFF_PROVIDER_CONFIG: providerPath, OPENBUFF_TELEMETRY: '0', DO_NOT_TRACK: '1', TERM: 'tmux-256color' }
  const tm = (args: string[], checked = true) => {
    const result = Bun.spawnSync([tmux!, '-f', '/dev/null', '-S', socket, ...args], { env, timeout: 2_000 })
    if (checked && !result.success) throw new Error(`tmux ${args[0]}: ${result.stderr.toString()}`)
    return result.stdout.toString()
  }
  const frame = () => tm(['capture-pane', '-p', '-t', pane])
  const press = (...keys: string[]) => tm(['send-keys', '-t', pane, ...keys])
  const type = (text: string) => tm(['send-keys', '-l', '-t', pane, text])
  const wait = async (matches: () => boolean, label: string, diagnostics = true) => {
    const deadline = performance.now() + 10_000
    while (!matches()) {
      if (performance.now() >= deadline) throw new Error(`Missing ${label}; calls=${calls.slice(0, 15).join(',')} step=${leadStep} trace=${leadTrace} status=${JSON.stringify(reservations().map(({ phase, terminal }) => ({ phase, terminal })))}${diagnostics ? `:\n${frame()}` : ''}`)
      await Bun.sleep(40)
    }
  }
  const see = (...labels: string[]) => wait(() => { const screen = frame(); return labels.every((label) => screen.includes(label)) }, labels.join(', '))
  const reservations = () => existsSync(ledgerPath) ? (JSON.parse(readFileSync(ledgerPath, 'utf8')) as { reservations: Array<{ sessionId: string; phase: string; terminal?: { outcome: string; summary: string } }> }).reservations : []
  const startRelay = () => Bun.spawn([process.execPath, '--no-env-file', '--no-install', entry, '--openbuff-local-coordination'], { cwd: profile, env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
  let relay: ReturnType<typeof startRelay> | undefined
  try {
    for (const path of [cwd, profile, home, runtime]) mkdirSync(path, { mode: 0o700 })
    writeFileSync(join(cwd, 'fixture.txt'), 'Owned fixture.\n')
    writeFileSync(providerPath, JSON.stringify({ defaultModel: 'fixture/test', agents: { base2: 'fixture/test' }, providers: {
      fixture: { type: 'openai-compatible', models: ['test'], baseURL: `http://127.0.0.1:${provider.port}/v1`,
        defaultCapabilities: { context: { windowTokens: 262_144, outputTokens: 512 }, pricing: { currency: 'USD', inputPerMillionTokens: 1, outputPerMillionTokens: 1 } } },
    } }))
    relay = startRelay()
    await wait(() => existsSync(join(profile, 'state', 'coordination', 'standalone', 'endpoint')), 'local relay', false)
    tm(['new-session', '-d', '-s', 'workers', '-x', '112', '-y', '26', '-c', cwd,
      process.execPath, '--no-env-file', '--no-install', entry])
    await see('Enter a coding task')
    expect(frame()).not.toContain('Workspace ·')
    press('F7'); await see('Workspace ·', 'L Set up Lead', 'Start a task')
    press('l'); await see('Lead conversation')
    press('m'); await see('Managed workers ·', 'G New grant')
    expect(calls).toEqual([])
    expect(existsSync(ledgerPath)).toBe(false)
    const fill = async (field: string, value: string) => {
      await see(`› ${field}`)
      press('C-u'); await see(`› ${field}: —`); type(value)
    }
    press('g'); await see('New worker grant', '› Roster agent')
    press('Tab'); await see('› Access'); press('Tab'); await fill('Budget (USD)', '500.00')
    press('Tab'); await fill('Concurrency', '2')
    press('Enter'); await see('Grant access?'); press('y'); await see('Grant created.')
    const assign = async (label: string, marker: string, confirm: string) => {
      await fill('Task name', label)
      press('Tab'); await fill('Task instructions', marker)
      press('Tab'); await fill('Budget (USD)', '50.00')
      press('Enter'); await see(confirm); press('y')
    }
    const delegate = async (label: string, marker: string, notice = 'Worker scheduled.') => {
      press('d'); await see('Choose a grant'); press('Down', 'Enter')
      await assign(label, marker, 'Delegate and start worker?'); await see(notice)
    }
    await delegate('Read fixture', 'WORKER_HOLD')
    await wait(() => calls.includes('WORKER_HOLD'), 'first worker request')
    await delegate('Independent check', 'WORKER_SECOND')
    await wait(() => calls.includes('WORKER_SECOND'), 'second worker request')
    await see('Read fixture', 'Independent check')
    captures.push({ label: 'wide-two-workers', contents: frame() })
    await delegate('Capacity check', 'MUST_NOT_START', 'at capacity')
    press('Escape'); await see('Choose a grant'); press('Escape'); await see('Read fixture', 'Independent check')
    expect(reservations()).toHaveLength(2)
    secondGate.resolve()
    await wait(() => reservations()[1]?.terminal?.outcome === 'completed', 'second worker cleanup receipt')
    expect(reservations()[0]?.phase).toBe('admitted')
    const ids = reservations().map((row) => row.sessionId)
    expect(new Set(ids).size).toBe(2)
    tm(['resize-window', '-t', 'workers:0', '-x', '66', '-y', '20'])
    press('Tab'); await see('P Pause'); press('p'); await see('Pause grant?'); press('y'); await see('Paused')
    expect(calls).toEqual(['WORKER_HOLD', 'WORKER_SECOND'])
    press('u'); await see('Resume grant?'); press('y'); await see('Active'); press('Tab')
    press('Up', 'Enter'); await see('Read fixture', 'Live')
    press('s'); await see('Guidance to Read fixture'); type('GUIDANCE_ONLY_A'); await see('GUIDANCE_ONLY_A')
    press('Enter'); await see('Send guidance?'); press('y'); await see('Guidance queued.')
    keep.resolve()
    await wait(() => observedGuide, 'guidance on the original worker')
    await see('read_files') // The first worker is still in its next provider turn.
    expect(reservations()[0]?.phase).toBe('admitted')
    press('o'); await see('Back (Esc)', 'Read fixture', 'read_files'); press('Escape'); await see('X Cancel')
    press('x'); await see('Cancel worker?'); press('y'); await see('Cancellation requested.')
    await wait(() => reservations()[0]?.terminal?.outcome === 'cancelled', 'exact first worker cancellation')
    expect(reservations()[1]?.terminal?.outcome).toBe('completed')
    captures.push({ label: 'narrow-joined-cancellation', contents: frame() })
    press('Escape'); await see('Independent check'); press('Down', 'Enter'); await see('Independent check', 'Run completed')
    press('r'); await assign('Repeat check', 'WORKER_REASSIGNED', 'Reassign worker?')
    await wait(() => reservations()[2]?.terminal?.outcome === 'completed', 'reassigned receipt')
    expect(reservations().slice(0, 2).map((row) => row.sessionId)).toEqual(ids)
    expect(calls).toEqual(['WORKER_HOLD', 'WORKER_SECOND', 'WORKER_HOLD', 'WORKER_REASSIGNED'])
    press('Escape'); await see('Repeat check'); press('Escape'); await see('Workspace ·'); press('Escape'); await see('Enter a coding task')
    type('LEAD_DELEGATE'); await see('LEAD_DELEGATE'); press('Enter')
    await wait(() => leadStep >= 2 && calls.includes('WORKER_FROM_LEAD'), 'Lead waiting on a separately executing worker')
    expect(leadStep).toBe(2)
    expect(reservations()[3]?.phase).toBe('admitted')
    leadWorker.resolve()
    await wait(() => leadSawReceipt && reservations()[3]?.terminal?.outcome === 'completed', 'exact worker receipt delivered back to Lead')
    expect(calls).not.toContain('unexpected')
    captures.push({ label: 'narrow-lead-after-wait', contents: frame() })
    press('Escape')
    await wait(() => !/Receiving response|Waiting for provider|Cancelling|Esc Stop/.test(frame()), 'Lead turn stopped before navigation')
    const beforeNavigation = calls.length
    press('F8'); await see('Current chat activity'); press('c'); await see('Role: Lead')
    press('m'); await see('Managed workers ·'); press('Tab'); await see('P Pause')
    press('v'); await see('Revoke grant?'); press('y'); await see('Revoked')
    press('Escape'); await see('Role: Lead'); press('Escape'); await see('Current chat activity')
    expect(calls).toHaveLength(beforeNavigation)
    expect(reservations()).toHaveLength(4)
    const evidence = process.env.OPENBUFF_MANAGED_TERMINAL_EVIDENCE
    if (evidence) writeFileSync(evidence, JSON.stringify({ calls, reservations: reservations().map(({ sessionId, phase, terminal }) => ({ sessionId, phase, terminal })), captures }, null, 2), { flag: 'wx', mode: 0o600 })
  } finally {
    keep.resolve(); afterGuide.resolve(); secondGate.resolve(); leadWorker.resolve(); afterLeadReceipt.resolve(); tm(['kill-server'], false)
    if (relay?.exitCode === null) { relay.kill('SIGTERM'); await relay.exited }
    provider.stop(true); rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

terminalTest('local Worktrees previews exact refs, owns separate strict writers, and never merges or forces cleanup', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ob-operator-worktrees-')))
  const cwd = join(root, 'source')
  const profile = join(root, 'profile')
  const home = join(root, 'home')
  const providerPath = join(root, 'provider.json')
  const pool = join(profile, 'state', 'worktree-allocations')
  const socket = join(root, 'tmux.sock')
  const entry = resolve(import.meta.dir, '../index.tsx')
  const markers = ['ISOLATED_RED', 'ISOLATED_BLUE']
  const calls: string[] = []
  const provider = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const input = await request.text()
    const marker = markers.find((item) => input.includes(item)) ?? 'unexpected'
    calls.push(marker)
    const turn = calls.filter((item) => item === marker).length
    const edit = marker !== 'unexpected' && (turn === 1 || (marker === markers[0] && turn === 2))
    const tool = { name: edit ? 'edit_transaction' : 'end_turn', arguments: JSON.stringify(edit ? {
      edits: [{ type: 'create', path: turn === 1 ? 'overlap.txt' : 'denied.txt', content: `${marker}\n` }],
    } : {}) }
    const event = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({ id: 'isolated-fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
    return new Response(event({ role: 'assistant' }, null) + event({ tool_calls: [{ index: 0, id: `edit-${calls.length}`, type: 'function', function: tool }] }, null) + event({}, 'tool_calls') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } })
  } })
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: home, XDG_RUNTIME_DIR: join(root, 'run'),
    OPENBUFF_CONFIG_DIR: profile, OPENBUFF_PROVIDER_CONFIG: providerPath, OPENBUFF_TELEMETRY: '0', DO_NOT_TRACK: '1', TERM: 'tmux-256color' }
  const git = (...args: string[]) => execFileSync('/usr/bin/git', [
    '-c', `core.hooksPath=${devNull}`, '-c', 'user.name=Owned Fixture', '-c', 'user.email=owned@invalid', ...args,
  ], { cwd, env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_ALLOW_PROTOCOL: '' }, encoding: 'utf8' }).trim()
  const tm = (args: string[], checked = true) => {
    const result = Bun.spawnSync([tmux!, '-f', devNull, '-S', socket, ...args], { env, timeout: 2_000 })
    if (checked && !result.success) throw new Error(`tmux ${args[0]}: ${result.stderr.toString()}`)
    return result.stdout.toString()
  }
  const frame = () => tm(['capture-pane', '-p', '-t', 'isolated:0.0'])
  const press = (...keys: string[]) => tm(['send-keys', '-t', 'isolated:0.0', ...keys])
  const type = (text: string) => tm(['send-keys', '-l', '-t', 'isolated:0.0', text])
  const wait = async (matches: () => boolean, label: string) => {
    const deadline = performance.now() + 10_000
    while (!matches()) {
      if (performance.now() >= deadline) throw new Error(`Missing ${label}; calls=${calls.join(',')}${existsSync(socket) ? `:\n${frame()}` : ''}`)
      await Bun.sleep(40)
    }
  }
  const see = (...labels: string[]) => wait(() => { const screen = frame(); return labels.every((label) => screen.includes(label)) }, labels.join(', '))
  const leave = async (label: string) => { press('Escape'); await wait(() => !frame().includes(label), `dismiss ${label}`) }
  const read = <T,>(file: string, empty: T) => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as T : empty
  const ledger = () => read(join(pool, 'workspace-workers.json'), {
    grants: [] as Array<{ id: string; worktree: { cwd: string }; mode: string; approvalMode: string; maxConcurrent: number }>,
    reservations: [] as Array<{ grantId: string; terminal?: { outcome: string } }>,
  })
  const allocations = () => read(join(pool, 'worktree-allocations.json'), { allocations: [] as Array<{ id: string; phase: string }> }).allocations
  let relay: ReturnType<typeof Bun.spawn> | undefined
  try {
    for (const path of [cwd, profile, home, env.XDG_RUNTIME_DIR]) mkdirSync(path, { mode: 0o700 })
    writeFileSync(join(profile, 'settings.json'), JSON.stringify({ landingView: 'workspace' }))
    git('init', '--quiet', '--template=', '--initial-branch=main')
    writeFileSync(join(cwd, 'fixture.txt'), 'Committed fixture.\n')
    writeFileSync(join(cwd, '.gitignore'), '*.ignored\n')
    git('add', '--', '.')
    git('commit', '--quiet', '-m', 'Owned fixture base')
    git('branch', 'selected')
    const base = git('rev-parse', 'refs/heads/selected')
    const refs = git('show-ref')
    const initial = git('worktree', 'list', '--porcelain')
    writeFileSync(join(cwd, 'fixture.txt'), 'Uncommitted operator source.\n')
    writeFileSync(providerPath, JSON.stringify({ defaultModel: 'fixture/test', agents: { base2: 'fixture/test' }, providers: {
      fixture: { type: 'openai-compatible', models: ['test'], baseURL: `http://127.0.0.1:${provider.port}/v1`,
        defaultCapabilities: { context: { windowTokens: 262_144, outputTokens: 512 }, pricing: { currency: 'USD', inputPerMillionTokens: 1, outputPerMillionTokens: 1 } } },
    } }))
    relay = Bun.spawn([process.execPath, '--no-env-file', '--no-install', entry, '--openbuff-local-coordination'], { cwd: profile, env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
    await wait(() => existsSync(join(profile, 'state', 'coordination', 'standalone', 'endpoint')), 'local relay')
    tm(['new-session', '-d', '-s', 'isolated', '-x', '132', '-y', '30', '-c', cwd, process.execPath, '--no-env-file', '--no-install', entry])
    await see('Workspace ·', 'M Managed workers', 'L Set up Lead')
    press('l'); await see('Lead conversation'); press('m'); await see('W Worktrees'); press('w'); await see('N Preview allocation')

    const fill = async (field: string, value: string) => {
      await see(`› ${field}`)
      press('C-u'); await see(`› ${field}: —`); type(value)
    }
    const allocationForm = 'Preview detached allocation'
    const preview = async (ref = 'refs/heads/selected') => {
      press('n'); await see(allocationForm); await fill('Exact ref', ref)
      press('Tab'); await see('› Roster agent'); press('Tab'); await fill('Budget (USD)', '500.00'); press('Enter')
    }
    await preview('HEAD'); await see('Use an exact branch ref'); expect(git('worktree', 'list', '--porcelain')).toBe(initial); await leave(allocationForm)
    await preview(); await see('Approve allocation?', base, 'refs/heads/selected')
    expect(allocations()).toEqual([])
    expect(ledger().grants).toEqual([])
    expect(git('worktree', 'list', '--porcelain')).toBe(initial)
    await leave('Approve allocation?'); press('y'); expect(allocations()).toEqual([]); await leave(allocationForm)
    const allocate = async (count: number, commit = base, unconfirmed = false) => {
      await preview(); await see('Approve allocation?', commit); press('y')
      await see(unconfirmed ? 'Allocation unconfirmed' : 'Detached worktree allocated.')
      expect(allocations()).toHaveLength(count)
      expect(allocations().at(-1)?.phase).toBe(unconfirmed ? 'allocating' : 'allocated')
    }
    await allocate(1); await allocate(2)
    const [a, b] = ledger().grants.map(({ worktree }) => worktree.cwd)
    expect(a).toBeDefined(); expect(b).toBeDefined(); expect(a).not.toBe(b)
    for (const grant of ledger().grants) {
      expect(grant).toMatchObject({ mode: 'write', approvalMode: 'strict', maxConcurrent: 1 })
      expect(git('worktree', 'list', '--porcelain')).toContain(`worktree ${grant.worktree.cwd}\nHEAD ${base}\ndetached`)
      expect(readFileSync(join(grant.worktree.cwd, 'fixture.txt'), 'utf8')).toBe('Committed fixture.\n')
    }
    expect(calls).toEqual([])
    const start = async (label: string, marker: string) => {
      press('Enter'); await see('Checkout'); press('d'); await fill('Task name', label)
      press('Tab'); await fill('Task instructions', marker)
      press('Tab'); await fill('Budget (USD)', '50.00')
      press('Enter'); await see('Delegate isolated worker?'); press('y')
    }
    const returnedToWorktree = async (checkout: string) => {
      // No reopening shortcuts. The approval must hand focus back to the same detail.
      const allocationPath = checkout.replace(/\/checkout$/, '')
      await wait(() => !frame().includes('Your input needed') && frame().includes('Managed workers ·') && frame().includes(allocationPath), 'original Worktree after approval')
    }
    // Both allocations use the same roster, but every exact edit still asks.
    // Wait for the selected answer to render before separately submitting it.
    const answer = async (choice: 'Allow once' | 'Deny') => {
      if (choice === 'Deny') press('Down')
      press('Enter'); await see(`Selected: ${choice}`); press('Enter')
    }
    press('Up'); await start('Write red', markers[0]!); await see('Allow the exact edit', 'Allow once')
    expect(existsSync(join(a!, 'overlap.txt'))).toBe(false)
    await answer('Allow once'); await wait(() => calls.length === 2, 'a separate edit request'); await see('Allow the exact edit', 'Allow once')
    expect(readFileSync(join(a!, 'overlap.txt'), 'utf8')).toBe(`${markers[0]}\n`)
    expect(existsSync(join(a!, 'denied.txt'))).toBe(false)
    await answer('Deny')
    await wait(() => ledger().reservations[0]?.terminal?.outcome === 'completed', 'first terminal receipt')
    expect(existsSync(join(a!, 'denied.txt'))).toBe(false)
    await returnedToWorktree(a!); press('Escape'); await see('N Preview allocation')
    press('Down'); await start('Write blue', markers[1]!); await see('Allow the exact edit', 'Allow once')
    expect(existsSync(join(b!, 'overlap.txt'))).toBe(false)
    await answer('Allow once'); await wait(() => ledger().reservations[1]?.terminal?.outcome === 'completed', 'second terminal receipt')
    expect(readFileSync(join(a!, 'overlap.txt'), 'utf8')).toBe(`${markers[0]}\n`)
    expect(readFileSync(join(b!, 'overlap.txt'), 'utf8')).toBe(`${markers[1]}\n`)
    await returnedToWorktree(b!); press('Escape'); await see('N Preview allocation')
    const pick = async (file = 'overlap.txt') => { press('Enter'); await see('Exact receipt', file); press('Space'); await see('Receipt selected'); await leave('Exact receipt') }
    press('Up'); await pick(); press('Down'); await pick()
    const review = async (result: string) => { press('a'); await see('Review manual integration?', 'No merge'); press('y'); await see(result) }
    await review('Integration blocked (overlap): "overlap.txt"')
    press('k'); await see('Keep separate?'); press('y'); await see('Kept separate')
    renameSync(join(b!, 'overlap.txt'), join(b!, 'blue.txt'))
    await review('stale-receipt')
    await pick('blue.txt')
    await review('Manual integration and fresh validation required.')
    await see('Merge preview', '2 changed paths')
    expect(git('show-ref')).toBe(refs)
    expect(readFileSync(join(cwd, 'fixture.txt'), 'utf8')).toBe('Uncommitted operator source.\n')
    expect(existsSync(join(cwd, 'overlap.txt'))).toBe(false)

    await allocate(3)
    const clean = ledger().grants[2]!.worktree.cwd
    press('Enter'); await see('Exact receipt', 'No changes'); press('c'); await see('Remove clean worktree?')
    const ignored = join(clean, 'operator.ignored')
    writeFileSync(ignored, 'retained operator data\n'); press('y'); await see('stale-receipt')
    expect(readFileSync(ignored, 'utf8')).toBe('retained operator data\n')
    unlinkSync(ignored); press('r'); await see('Exact receipt', 'No changes'); press('c'); await see('Remove clean worktree?'); press('y'); await see('Worktree removed')
    expect(git('worktree', 'list', '--porcelain')).not.toContain(clean)
    press('Escape'); await see('N Preview allocation')
    writeFileSync(join(cwd, '.gitattributes'), '*.txt text eol=crlf\n')
    git('add', '--', '.gitattributes'); git('commit', '--quiet', '-m', 'Fixture checkout conversion')
    git('branch', '-f', 'selected', 'HEAD')
    await allocate(4, git('rev-parse', 'HEAD'), true)
    press('Enter'); await see('allocation-unconfirmed', 'manually prepared local worktree')
    expect(ledger().grants).toHaveLength(3)
    expect(calls).toEqual([markers[0], markers[0], markers[0], markers[1], markers[1]])
  } finally {
    tm(['kill-server'], false)
    if (relay?.exitCode === null) { relay.kill('SIGTERM'); await relay.exited }
    provider.stop(true); rmSync(root, { recursive: true, force: true })
  }
}, 90_000)
