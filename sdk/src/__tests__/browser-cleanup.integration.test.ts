import { expect, test } from 'bun:test'
import { createServer } from 'node:http'
import { rmSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createRunJournal } from '@codebuff/agent-runtime/util/run-journal'

import { OpenbuffClient } from '../client'
import { __setBrowserUserDataDirRemoverForTest, stopBrowserSessionsByOwner } from '../tools/browser-logs'

import type { LaunchEvent } from '@codebuff/common/types/contracts/execution-context'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import type { JobOwner } from '@codebuff/common/util/job-registry'
import type { AddressInfo } from 'node:net'

const executable = process.env.CHROME_PATH

test.skipIf(!executable || process.platform !== 'linux')(
  'persistent owned browser cleanup failure keeps one journal, finish and SDK outcome',
  async () => {
    const cwd = await realpath(await mkdtemp(path.join(tmpdir(), 'ob-browser-cleanup-')))
    const site = createServer((_req, res) => {
      res.setHeader('Content-Type', 'text/html')
      res.end('<title>Owned cleanup fixture</title>')
    })
    await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}`
    const journal = createRunJournal({ path: ':memory:' })
    const events: PrintModeEvent[] = []
    let owner: JobOwner | undefined
    const refused = new Set<string>()
    const client = new OpenbuffClient({
      cwd, projectFiles: {}, knowledgeFiles: {}, repositoryIntelligence: false,
      harnessStateDir: path.join(cwd, 'harness'), approvalMode: 'allow-all',
      hostConfiguration: {
        environment: { PATH: '/usr/bin:/bin', CHROME_PATH: executable, OPENBUFF_BROWSER_INTERACTION_ORIGINS: url, OPENBUFF_TELEMETRY: '0', DO_NOT_TRACK: '1' },
        platform: process.platform, invocationCwd: cwd, projectRoot: cwd,
        home: { kind: 'none' }, globals: { kind: 'disabled' }, selection: { kind: 'none' },
        trust: { ancestorConfig: false, projectReadableRoots: false },
      },
      recordExecution: (event: LaunchEvent) => {
        if (event.phase === 'spawn-observed' && event.facts.family === 'chrome' &&
            event.facts.correlation?.kind === 'action') {
          owner = event.facts.correlation.owner
        }
      },
    })
    // This internal fixture invokes the private legacy browser tool. Opening
    // the owned local page needs no model or terminal command.
    const agent = {
      id: 'browser-cleanup-probe', displayName: 'Browser cleanup probe',
      model: 'fixture/offline', toolNames: ['browser_logs', 'set_output'],
      outputMode: 'structured_output',
      handleSteps: function* ({ params }: { params?: { url?: string } }) {
        const { toolResult } = yield {
          toolName: 'browser_logs', input: { type: 'navigate', url: params?.url },
        }
        const observed = toolResult?.[0]?.value
        if (!observed?.success) throw new Error('The owned fixture page was not reached.')
        yield { toolName: 'set_output', input: { observedTitle: observed.title } }
      },
    } as unknown as AgentDefinition
    // Only fail removal of the live session profile, not the launch probe's.
    // The actual Chrome process still exits through the normal teardown path.
    __setBrowserUserDataDirRemoverForTest(profile => {
      if (path.basename(profile).startsWith('openbuff-browser-probe-')) {
        rmSync(profile, { recursive: true, force: true })
        return true
      }
      refused.add(profile)
      return false
    })
    try {
      const run = await client.run({ agent, params: { url }, prompt: 'Read the local fixture title.',
        journalWriter: journal, handleEvent: event => { events.push(event) } })
      expect(owner).toBeDefined()
      expect(refused.size).toBeGreaterThan(0)
      expect(run.runOutcome).toMatchObject({ termination: 'cleanup_failure', cause: { code: 'browser_cleanup_unconfirmed' } })
      expect(events.find(event => event.type === 'finish')).toMatchObject({ runOutcome: run.runOutcome })
      await journal.forceFlush()
      const runId = run.sessionState?.mainAgentState.runId
      expect(runId).toBeDefined()
      expect(journal.events(runId!).filter(event => (event.payload as { terminal?: boolean })?.terminal)).toEqual([
        expect.objectContaining({ payload: expect.objectContaining({ runOutcome: run.runOutcome }) }),
      ])
    } finally {
      __setBrowserUserDataDirRemoverForTest(null)
      if (owner) await stopBrowserSessionsByOwner(owner)
      for (const profile of refused) await rm(profile, { recursive: true, force: true })
      await journal.close()
      site.closeAllConnections()
      await new Promise<void>(resolve => site.close(() => resolve()))
      await rm(cwd, { recursive: true, force: true })
    }
  },
  40_000,
)
