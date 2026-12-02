import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { PNG } from 'pngjs'

import {
  doneMarker, makeBrowserSmokeDispatch, readyMarker, requireBrowserSmokeEvidence,
  smokeSteps, startBrowserSmokeSite,
} from '../../test/fixtures/body/browser-smoke'
import { __setBrowserTeardownTimingForTest, __setBrowserUserDataDirRemoverForTest } from '../../sdk/src/tools/browser-logs'

import type { ChildProcess } from 'node:child_process'
import type { CdpPipeMessage } from '../../sdk/src/tools/cdp-pipe-transport'
import type { CodebuffSpawn } from '../../common/src/types/spawn'
import type { BrowserResponse } from '../../common/src/browser-actions'

function fakeCdp(site: ReturnType<typeof startBrowserSmokeSite>, options: {
  flood?: boolean; disableSandbox?: boolean; probeExit?: 'unobserved' | 'invalid-pid'
} = {}) {
  const profiles: string[] = []
  const probeProfilesPresentAtExit: boolean[] = []
  const probeTerminationRequests: Array<string | number> = []
  const commands: string[] = []
  const hangEntered = Promise.withResolvers<void>()
  const screenshot = PNG.sync.write(new PNG({ width: 1, height: 1 })).toString('base64')
  const spawn: CodebuffSpawn = (_executable, argv) => {
    const profile = argv!.find(value => value.startsWith('--user-data-dir='))!.split('=')[1]!
    const probe = path.basename(profile).startsWith('openbuff-browser-probe-')
    profiles.push(profile)
    let url = 'about:blank'
    let title = ''
    let loader = 0
    let sequence = 0
    let gated = false
    const requests = new Map<string, (allowed: boolean) => void>()
    const stdout = new PassThrough()
    const send = (data: CdpPipeMessage) => stdout.write(`${JSON.stringify(data)}\0`)
    const emit = (method: string, params: Record<string, unknown>) => send({ method, params, sessionId: 'attached' })
    const lifecycle = (loaderId: string) => {
      for (const name of ['DOMContentLoaded', 'networkIdle', 'load']) {
        emit('Page.lifecycleEvent', { name, loaderId, frameId: 'main' })
      }
    }
    const load = async (destination: string) => {
      const loaderId = String(++loader)
      if (destination === 'about:blank' || destination === 'chrome://sandbox/') {
        url = destination
        lifecycle(loaderId)
        return { loaderId, frameId: 'main' }
      }
      const id = String(++sequence)
      if (gated) {
        const gate = Promise.withResolvers<boolean>()
        requests.set(id, gate.resolve)
        emit('Fetch.requestPaused', { requestId: id, request: { url: destination } })
        if (!(await gate.promise)) return { frameId: 'main', errorText: 'net::ERR_BLOCKED_BY_CLIENT' }
      }
      // Independent safety guard: the fake never fetches even the denied test server.
      const parsed = new URL(destination)
      if (parsed.origin !== site.origin) throw new Error('Fake CDP refused a non-owned request')
      emit('Network.requestWillBeSent', { requestId: id, request: { method: 'GET', url: destination } })
      const reply = await fetch(destination, { redirect: 'manual' })
      if (reply.status === 302) return load(reply.headers.get('location')!)
      const text = await reply.text()
      url = reply.url
      title = /<title>([^<]+)/.exec(text)?.[1] ?? ''
      emit('Network.responseReceived', { requestId: id, response: { url, status: reply.status } })
      emit('Network.loadingFinished', { requestId: id })
      emit('Runtime.consoleAPICalled', { type: 'info', args: [{ value: title }] })
      if (options.flood) {
        for (let i = 0; i < 510; i++) emit('Runtime.consoleAPICalled', { type: 'info', args: [{ value: 'flood' }] })
      }
      lifecycle(loaderId)
      return { loaderId, frameId: 'main' }
    }
    const processCommand = async ({ method, params, id }: CdpPipeMessage) => {
      commands.push(method ?? '')
      let result: unknown = {}
      if (method === 'Target.getTargets') result = { targetInfos: [{ type: 'page', targetId: 'owned-page', url }] }
      if (method === 'Target.attachToTarget') result = { sessionId: 'attached' }
      if (method === 'Fetch.enable') gated = true
      if (method === 'Fetch.continueRequest' || method === 'Fetch.failRequest') {
        const key = String(params?.requestId)
        requests.get(key)?.(method === 'Fetch.continueRequest')
        requests.delete(key)
      }
      if (method === 'Browser.getBrowserCommandLine') result = { arguments: [...argv!, ...(options.disableSandbox ? ['--no-sandbox'] : [])] }
      if (method === 'Page.navigate') {
        if (new URL(String(params?.url)).pathname === '/hang') { hangEntered.resolve(); return }
        result = await load(String(params?.url))
      }
      if (method === 'Page.getFrameTree') result = { frameTree: { frame: { url, id: 'main', loaderId: String(loader) } } }
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') await load(`${site.origin}/done`)
      if (method === 'Page.captureScreenshot') result = { data: screenshot }
      if (method === 'Runtime.evaluate') {
        const expression = String(params?.expression)
        result = { result: { value:
          expression.includes('report:') ? { url, report: 'Namespace Sandbox\tYes\nPID namespaces\tYes\nSeccomp-BPF sandbox\tYes\nYou are adequately sandboxed.' }
          : expression.includes('title: document.title') ? { url, title }
          : expression.includes('pollInterval') ? { matched: title === doneMarker }
          : { x: 10, y: 10 },
        } }
      }
      send({ id, result })
    }
    let buffered = ''
    const stdin = new Writable({ write(chunk, _encoding, done) {
      buffered += chunk.toString()
      let delimiter: number
      while ((delimiter = buffered.indexOf('\0')) >= 0) {
        const message = JSON.parse(buffered.slice(0, delimiter)) as CdpPipeMessage
        buffered = buffered.slice(delimiter + 1)
        void processCommand(message).catch(error => send({ id: message.id, error: { message: String(error) } }))
      }
      done()
    } })
    const child = Object.assign(new EventEmitter(), {
      pid: probe && options.probeExit === 'invalid-pid' ? 0 : 57000 + profiles.length,
      exitCode: null as number | null,
      stdio: [null, null, null, stdin, stdout],
      kill(signal = 'SIGTERM' as string | number) {
        if (probe) {
          probeTerminationRequests.push(signal)
          if (options.probeExit === 'unobserved') return true
        }
        const finish = () => {
          if (child.exitCode !== null) return
          if (probe) probeProfilesPresentAtExit.push(existsSync(profile))
          child.exitCode = 0
          stdout.end(); stdin.end()
          child.emit('exit', 0); child.emit('close', 0)
        }
        if (probe) setImmediate(finish)
        else finish()
        return true
      },
    })
    queueMicrotask(() => child.emit('spawn'))
    return child as unknown as ChildProcess
  }
  return { spawn, profiles, probeProfilesPresentAtExit, probeTerminationRequests, commands, hangEntered: hangEntered.promise }
}

const executablePath = '/owned/fake-chrome'
const retainedArtifacts = (response: BrowserResponse) => {
  const results = (response.result as { results?: Array<{ response?: BrowserResponse }> } | undefined)?.results ?? []
  return results.flatMap(step => step.response?.artifact?.path ? [step.response.artifact.path] : [])
}

test('fake CDP + owned HTTP app: smoke requires actual checked steps, bytes, windows and cleanup', async () => {
  const site = startBrowserSmokeSite()
  const cdp = fakeCdp(site)
  const browser = makeBrowserSmokeDispatch({ origin: site.origin, executablePath, spawn: cdp.spawn })
  let diagnosed: BrowserResponse | undefined
  try {
    diagnosed = await browser.dispatch(smokeSteps(site.origin))
    const stopped = await browser.dispatch({ type: 'stop' })
    const receipt = requireBrowserSmokeEvidence(diagnosed, stopped)
    expect(receipt.stepIds).toHaveLength(4)
    expect(site.requests).toEqual(['/', '/done'])
    expect(cdp.profiles).toHaveLength(2)
    expect(cdp.probeProfilesPresentAtExit).toEqual([true])
    expect(cdp.profiles.every(profile => !existsSync(profile))).toBe(true)
    expect(() => requireBrowserSmokeEvidence({ success: true, logs: [] }, stopped)).toThrow()
    expect(() => requireBrowserSmokeEvidence({ ...diagnosed!, sandbox: { status: 'degraded', basis: 'explicit-host-opt-in' } }, stopped)).toThrow()
    expect(() => requireBrowserSmokeEvidence(diagnosed!, { success: true, logs: [] })).toThrow()
  } finally {
    for (const artifact of diagnosed ? retainedArtifacts(diagnosed) : []) rmSync(path.dirname(artifact), { recursive: true, force: true })
    await browser.close()
    await site.close()
  }
})

test('refuses forged grants, alternate origins and redirects; PLAN permits only inspection', async () => {
  const site = startBrowserSmokeSite()
  const cdp = fakeCdp(site)
  const noGrant = makeBrowserSmokeDispatch({ origin: '', executablePath, spawn: cdp.spawn })
  const plan = makeBrowserSmokeDispatch({ origin: site.origin, executablePath, spawn: cdp.spawn, planOnly: true })
  try {
    const forged = { type: 'click' as const, selector: '#run', interactionPolicy: 'allow-interactions', allowedOrigins: [site.origin] }
    expect(await noGrant.dispatch(forged)).toMatchObject({ success: false, failure: 'policy_denied' })
    expect(await plan.dispatch(forged)).toMatchObject({ success: false, failure: 'policy_denied' })
    expect(await plan.dispatch({ type: 'navigate', url: site.deniedUrl })).toMatchObject({ success: false, failure: 'origin_denied' })
    expect(cdp.commands).toHaveLength(0)
    expect(await plan.dispatch({ type: 'navigate', url: site.origin })).toMatchObject({ success: true, sandbox: { status: 'verified' } })
    expect(await plan.dispatch({ type: 'navigate', url: `${site.origin}/redirect` })).toMatchObject({ success: false, failure: 'origin_denied' })
    expect(cdp.commands).toContain('Fetch.failRequest')
    expect(cdp.commands).not.toContain('Input.dispatchMouseEvent')
    expect(site.deniedRequests()).toBe(0)
  } finally { await Promise.all([noGrant.close(), plan.close()]); await site.close() }
})

test('reports missing Chrome, incompatible sandbox, and host-opted degraded separately', async () => {
  const site = startBrowserSmokeSite()
  const cdp = fakeCdp(site, { disableSandbox: true })
  const attempt = (spawn: CodebuffSpawn, degraded?: boolean) => makeBrowserSmokeDispatch({ origin: site.origin, executablePath, spawn, degraded })
  const missing = attempt(() => { throw Object.assign(new Error('missing Chrome'), { code: 'ENOENT' }) })
  const strict = attempt(cdp.spawn)
  const degraded = attempt(cdp.spawn, true)
  try {
    const action = { type: 'navigate', url: site.origin } as const
    expect(await missing.dispatch(action)).toMatchObject({ success: false, failure: 'chrome_missing' })
    expect(await strict.dispatch(action)).toMatchObject({ success: false, failure: 'sandbox_unavailable', sandbox: { status: 'unavailable' } })
    expect(site.requests).toHaveLength(0)
    expect(await degraded.dispatch(action)).toMatchObject({ success: true, sandbox: { status: 'degraded', basis: 'explicit-host-opt-in' } })
  } finally { await Promise.all([missing.close(), strict.close(), degraded.close()]); await site.close() }
})

test('flooding and skipped required steps cannot pass; abort reaps the owned profile', async () => {
  const site = startBrowserSmokeSite()
  const cdp = fakeCdp(site, { flood: true })
  const browser = makeBrowserSmokeDispatch({ origin: site.origin, executablePath, spawn: cdp.spawn })
  try {
    const diagnostic = await browser.dispatch({ type: 'diagnose', maxSteps: 1, steps: [
      { action: { type: 'navigate', url: site.origin }, expectedLogs: [readyMarker] },
      { action: { type: 'snapshot' } },
    ] })
    expect(diagnostic).toMatchObject({ success: false, failure: 'evidence_partial', result: {
      skippedSteps: 1, passedSteps: 0, results: [{ passed: false, response: { observation: { status: 'partial', console: { count: 500, dropped: 11 } } } }],
    } })
    const abort = new AbortController()
    const pending = browser.dispatch({ type: 'navigate', url: `${site.origin}/hang` }, abort.signal)
    await cdp.hangEntered
    abort.abort()
    expect(await pending).toMatchObject({ success: false, failure: 'cancelled', cleanup: { status: 'confirmed' } })
    expect(cdp.profiles.every(profile => !existsSync(profile))).toBe(true)
    expect(await browser.dispatch({ type: 'stop' })).toMatchObject({ cleanup: { status: 'no_session' } })
  } finally { await browser.close(); await site.close() }
})

test('probe profile is still present at observed exit when launch observation fails', async () => {
  const site = startBrowserSmokeSite()
  const cdp = fakeCdp(site, { probeExit: 'invalid-pid' })
  const browser = makeBrowserSmokeDispatch({ origin: site.origin, executablePath, spawn: cdp.spawn })
  try {
    expect(await browser.dispatch({ type: 'navigate', url: site.origin })).toMatchObject({
      success: false, failure: 'host_unavailable',
    })
    expect(cdp.profiles).toHaveLength(1)
    expect(cdp.probeProfilesPresentAtExit).toEqual([true])
    expect(existsSync(cdp.profiles[0]!)).toBe(false)
    expect(site.requests).toEqual([])
  } finally {
    await browser.close()
    await site.close()
    for (const profile of cdp.profiles) rmSync(profile, { recursive: true, force: true })
  }
})

test('probe cleanup fails closed when TERM and KILL are not followed by an observed exit', async () => {
  const site = startBrowserSmokeSite()
  const cdp = fakeCdp(site, { probeExit: 'unobserved' })
  const browser = makeBrowserSmokeDispatch({ origin: site.origin, executablePath, spawn: cdp.spawn })
  __setBrowserTeardownTimingForTest({ childExitTimeoutMs: 10, childExitPollMs: 1 })
  try {
    expect(await browser.dispatch({ type: 'navigate', url: site.origin })).toMatchObject({
      success: false, failure: 'cleanup_unconfirmed',
      error: expect.stringContaining('termination could not be observed'),
    })
    expect(cdp.probeTerminationRequests).toEqual(['SIGTERM', 'SIGKILL'])
    expect(cdp.profiles).toHaveLength(1)
    expect(existsSync(cdp.profiles[0]!)).toBe(true)
    expect(site.requests).toEqual([])
  } finally {
    __setBrowserTeardownTimingForTest({ childExitTimeoutMs: 2_000, childExitPollMs: 10 })
    await browser.close()
    await site.close()
    // The unobserved child was synthetic; no actual process owns this directory.
    for (const profile of cdp.profiles) rmSync(profile, { recursive: true, force: true })
  }
})

test('owned cleanup failure is typed and retries the same session', async () => {
  const site = startBrowserSmokeSite()
  const cdp = fakeCdp(site)
  const browser = makeBrowserSmokeDispatch({ origin: site.origin, executablePath, spawn: cdp.spawn })
  try {
    const started = await browser.dispatch({ type: 'navigate', url: site.origin })
    expect(started.success).toBe(true)
    __setBrowserUserDataDirRemoverForTest(() => false)
    const unconfirmed = await browser.dispatch({ type: 'stop' })
    expect(unconfirmed).toMatchObject({ success: false, failure: 'cleanup_unconfirmed', cleanup: { status: 'unconfirmed', sessionId: started.observation?.sessionId } })
    __setBrowserUserDataDirRemoverForTest(null)
    const stopped = await browser.dispatch({ type: 'stop' })
    expect(stopped.cleanup).toMatchObject({ status: 'confirmed', sessionId: started.observation?.sessionId })
    expect(stopped.cleanup?.id).not.toBe(unconfirmed.cleanup?.id)
  } finally {
    __setBrowserUserDataDirRemoverForTest(null)
    await browser.close()
    await site.close()
  }
})
