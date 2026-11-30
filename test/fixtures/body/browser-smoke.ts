import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import path from 'node:path'

import { executionFixture } from '../../../common/src/mcp/__tests__/execution-fixture'
import { browserLogs } from '../../../sdk/src/tools/browser-logs'
import { captureBrowserHostPolicy } from '../../../sdk/src/tools/browser-logs-policy'

import type { BrowserAction, BrowserResponse } from '../../../common/src/browser-actions'
import type { CodebuffSpawn } from '../../../common/src/types/spawn'
import type { BrowserSessionOwner } from '../../../sdk/src/tools/browser-logs'

export const readyMarker = 'p57-owned-page-ready'
export const doneMarker = 'p57-owned-click-complete'

export function startBrowserSmokeSite() {
  const requests: string[] = []
  let deniedRequests = 0
  const denied = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
    deniedRequests++
    return new Response('unexpected request')
  } })
  const deniedUrl = `http://127.0.0.1:${denied.port}/must-not-reach`
  const site = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    const pathname = new URL(req.url).pathname
    requests.push(pathname)
    if (pathname === '/redirect') return new Response(null, { status: 302, headers: { location: deniedUrl } })
    if (pathname === '/favicon.ico') return new Response(null, { status: 204 })
    const done = pathname === '/done'
    const marker = done ? doneMarker : readyMarker
    return new Response(`<!doctype html><title>${marker}</title><link rel="icon" href="data:,"><main>${marker}</main>${done ? '' : '<a id="run" href="/done">Run check</a>'}<script>console.info(${JSON.stringify(marker)})</script>`, {
      headers: { 'content-type': 'text/html', 'cache-control': 'no-store' },
    })
  } })
  return {
    origin: `http://127.0.0.1:${site.port}`, deniedUrl, requests,
    deniedRequests: () => deniedRequests,
    close: async () => { await Promise.all([site.stop(true), denied.stop(true)]) },
  }
}

export type BrowserSmokeDispatch = (action: BrowserAction, signal?: AbortSignal) => Promise<BrowserResponse>

export function makeBrowserSmokeDispatch(options: {
  origin: string
  executablePath: string
  spawn?: CodebuffSpawn
  planOnly?: boolean
  degraded?: boolean
  cacheScope?: object
}) {
  const fixture = executionFixture()
  const owner: BrowserSessionOwner = {
    clientSessionId: randomUUID(), rootRunId: 'p57-smoke', parentRunId: 'p57-smoke', parentAgentId: 'browser-use',
  }
  const policy = captureBrowserHostPolicy({
    OPENBUFF_BROWSER_INTERACTION_ORIGINS: options.origin,
    OPENBUFF_BROWSER_SANDBOX: options.degraded ? 'degraded' : undefined,
  }, options.planOnly)
  const dispatch: BrowserSmokeDispatch = async (action, signal) => {
    const result = await browserLogs(action, owner, {
      ...fixture.context(signal), resources: fixture.resources, policy,
      executablePath: options.executablePath, spawn: options.spawn,
      cacheScope: options.cacheScope ?? fixture.context().cacheScope,
    })
    const response = result.find(part => part.type === 'json')?.value
    assert(response, 'No native browser result')
    return response
  }
  return { dispatch, close: async () => {
    try { await dispatch({ type: 'stop' }) } finally { fixture.close() }
  } }
}

export function requireBrowserSmokeEvidence(
  diagnostic: BrowserResponse,
  stopped: BrowserResponse,
) {
  assert(diagnostic.success && diagnostic.sandbox?.status === 'verified',
    `Required browser steps or sandbox withheld: ${diagnostic.failure ?? diagnostic.sandbox?.status ?? 'missing'} (${diagnostic.error ?? 'no details'})`)
  const result = diagnostic.result as { results?: Array<{ label?: string; passed?: boolean; response?: BrowserResponse }>; passedSteps?: number; skippedSteps?: number; omittedMedia?: number } | undefined
  const labels = ['ready', 'click', 'confirmed', 'capture']
  assert(result && result.passedSteps === labels.length && result.skippedSteps === 0 && result.omittedMedia === 0, 'Missing required diagnostic steps or media')
  assert.deepEqual(result.results?.map(step => step.label), labels)
  const responses = result.results!.map(({ passed, response }) => {
    assert(passed && response?.success && response.sandbox?.status === 'verified')
    const observation = response.observation
    assert(observation?.status === 'complete' && observation.stepId && observation.console.id && observation.network.id)
    assert.equal(observation.console.count, response.logs.length)
    assert.equal(observation.network.count, response.networkEvents?.length)
    assert.equal(observation.console.dropped + observation.network.dropped + observation.network.pending, 0)
    return { response, observation }
  })
  const [ready, click, confirmed, capture] = responses as [typeof responses[number], typeof responses[number], typeof responses[number], typeof responses[number]]
  assert(ready.response.logs.some(log => log.message === readyMarker) && ready.response.networkEvents?.some(event => event.status === 200 && new URL(event.url).pathname === '/'), 'Startup window is missing the expected console message or document response')
  assert(click.response.logs.some(log => log.message === doneMarker) && click.response.networkEvents?.some(event => event.status === 200 && new URL(event.url).pathname === '/done'), 'Click window is missing the expected console message or document response')
  assert(confirmed.response.title === doneMarker && confirmed.response.url?.endsWith('/done'), 'The required click outcome was not observed')
  const ids = responses.flatMap(({ observation }) => [observation.stepId, observation.console.id, observation.network.id])
  assert.equal(new Set(ids).size, labels.length * 3)
  assert(responses.every(({ observation }) => observation.sessionId === ready.observation.sessionId && observation.targetId === ready.observation.targetId))
  const artifact = capture.response.artifact
  assert(artifact?.mediaType === 'image/png' && capture.response.screenshotAttached)
  const bytes = readFileSync(artifact.path)
  assert.equal(bytes.length, artifact.bytes)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), artifact.sha256)
  assert.equal(capture.observation.captureId, `${capture.observation.stepId}:${artifact.sha256}`)
  assert(stopped.success && stopped.cleanup?.status === 'confirmed' && stopped.cleanup.id && stopped.cleanup.sessionId === ready.observation.sessionId, 'Cleanup did not confirm the session that produced the evidence')
  return { stepIds: responses.map(({ observation }) => observation.stepId), cleanupId: stopped.cleanup.id }
}

export const smokeSteps = (origin: string): BrowserAction => ({ type: 'diagnose', steps: [
  { label: 'ready', action: { type: 'navigate', url: origin, waitUntil: 'networkidle0' }, expectedLogs: [readyMarker], noJsErrors: true, noNetworkErrors: true },
  { label: 'click', action: { type: 'click', selector: '#run', waitForNavigation: true }, expectedLogs: [doneMarker], noJsErrors: true, noNetworkErrors: true },
  { label: 'confirmed', action: { type: 'wait_for', text: doneMarker, timeout: 1_500 }, noJsErrors: true, noNetworkErrors: true },
  { label: 'capture', action: { type: 'screenshot', screenshotCompression: 'png' }, noJsErrors: true, noNetworkErrors: true },
] })

// Native assertions, if explicitly selected, run only in a loopback-only
// namespace created by the caller. No install, download, provider, or fallback.
if (import.meta.main) {
  const executablePath = process.env.P57_CHROME_PATH
  const parentNetns = process.env.P57_PARENT_NETNS
  if (process.platform !== 'linux' || !executablePath || !path.isAbsolute(executablePath) || !existsSync(executablePath) ||
    !parentNetns || parentNetns === readlinkSync('/proc/self/ns/net') || Object.keys(networkInterfaces()).some(name => name !== 'lo')) {
    console.error('P5.7 native browser smoke unavailable: select an installed Chromium and a separate loopback-only network namespace.')
    process.exitCode = 2
  } else {
    const scratch = mkdtempSync(path.join(tmpdir(), 'p57-native-'))
    const site = startBrowserSmokeSite()
    const processes: Array<{ pid?: number; exitCode: () => number | null; signalCode: () => string | null; profile: string }> = []
    const browser = makeBrowserSmokeDispatch({ origin: site.origin, executablePath, spawn: (command, args, options) => {
      const child = spawn(command, [...args ?? []], {
        ...options, env: { PATH: '/usr/bin:/bin', HOME: scratch, XDG_RUNTIME_DIR: scratch, LANG: 'C.UTF-8' },
      })
      processes.push({ pid: child.pid, exitCode: () => child.exitCode, signalCode: () => child.signalCode,
        profile: args?.find(arg => arg.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length) ?? '' })
      return child
    } })
    let outcome: BrowserResponse | undefined
    try {
      outcome = await browser.dispatch(smokeSteps(site.origin))
      const stopped = await browser.dispatch({ type: 'stop' })
      const receipt = requireBrowserSmokeEvidence(outcome, stopped)
      assert(site.requests.includes('/') && site.requests.includes('/done'), 'The owned loopback server did not receive both expected requests')
      const cleanup = processes.map(proc => ({ pid: proc.pid, exitCode: proc.exitCode(), signalCode: proc.signalCode(), profileRemoved: !!proc.profile && !existsSync(proc.profile) }))
      assert(cleanup.length >= 2 && cleanup.every(proc => proc.pid && (proc.exitCode !== null || proc.signalCode !== null) && proc.profileRemoved),
        `Chrome probe or session cleanup was not observed: ${JSON.stringify(cleanup)}`)
      console.log(JSON.stringify({ status: 'passed', backend: 'native-chromium', ...receipt }))
    } catch (error) {
      const unavailable = outcome?.failure === 'chrome_missing' || outcome?.failure === 'sandbox_unavailable' || outcome?.failure === 'startup_failed'
      console.error(JSON.stringify({ status: unavailable ? 'unavailable' : 'failed', failure: outcome?.failure, error: String(error) }))
      process.exitCode = unavailable ? 2 : 1
    } finally {
      try { await browser.close() } finally {
        await site.close()
        rmSync(scratch, { recursive: true, force: true })
      }
    }
  }
}
