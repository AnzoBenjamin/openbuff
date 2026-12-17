#!/usr/bin/env node

import { parseArgs } from 'node:util'

const WORKFLOW_API_URL =
  'https://api.github.com/repos/AnzoBenjamin/openbuff/actions/workflows/cli-release-prod.yml'
const WORKFLOW_WEB_URL =
  'https://github.com/AnzoBenjamin/openbuff/actions/workflows/cli-release-prod.yml'
const RELEASE_ACTIONS_URL = 'https://github.com/AnzoBenjamin/openbuff/actions'

type FetchLike = typeof fetch

function log(message: string) {
  console.log(message)
}

function fail(message: string): never {
  throw new Error(message)
}

function formatTimestamp() {
  const now = new Date()
  const options = {
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  } as const
  return now.toLocaleDateString('en-US', options)
}

export type ReleaseInputs = {
  release_commit: string
  release_version: string
  qualification_run_id: string
}

export function validateReleaseInputs(inputs: ReleaseInputs): ReleaseInputs {
  if (
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(inputs.release_commit) ||
    !/^\d+\.\d+\.\d+$/.test(inputs.release_version) ||
    !/^[1-9][0-9]*$/.test(inputs.qualification_run_id)
  ) {
    fail(
      'Provide a full already-versioned release commit, production version and successful qualification run ID.',
    )
  }
  return inputs
}

export function getGitHubToken(env: NodeJS.ProcessEnv): string {
  const token = env.OPENBUFF_GITHUB_TOKEN ?? env.CODEBUFF_GITHUB_TOKEN
  if (!token) {
    fail(
      'OPENBUFF_GITHUB_TOKEN or CODEBUFF_GITHUB_TOKEN environment variable is required but not set.',
    )
  }
  return token
}

async function readGitHubError(response: Response): Promise<string> {
  const text = await response.text()
  if (!text) return response.statusText || 'empty response'
  try {
    const parsed = JSON.parse(text) as { message?: unknown }
    if (typeof parsed.message === 'string') return parsed.message
  } catch {
    // Use the bounded plain-text response below.
  }
  return text.slice(0, 500)
}

async function requireGitHubSuccess(response: Response, action: string) {
  if (response.ok) return
  const detail = await readGitHubError(response)
  fail(`${action} failed with HTTP ${response.status}: ${detail}`)
}

export async function triggerWorkflow(
  releaseInputs: ReleaseInputs,
  options: {
    token: string
    fetchImpl?: FetchLike
    sleep?: (milliseconds: number) => Promise<void>
    now?: () => number
    verificationAttempts?: number
  },
): Promise<{ runId: number; htmlUrl: string }> {
  const inputs = validateReleaseInputs(releaseInputs)
  const fetchImpl = options.fetchImpl ?? fetch
  const sleep = options.sleep ?? ((milliseconds) => Bun.sleep(milliseconds))
  const now = options.now ?? Date.now
  const dispatchedAt = now()
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${options.token}`,
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28',
  }

  const dispatchResponse = await fetchImpl(`${WORKFLOW_API_URL}/dispatches`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ref: 'main',
      inputs,
    }),
  })
  await requireGitHubSuccess(dispatchResponse, 'Workflow dispatch')

  const attempts = options.verificationAttempts ?? 5
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await sleep(2_000)
    const runsResponse = await fetchImpl(
      `${WORKFLOW_API_URL}/runs?event=workflow_dispatch&branch=main&per_page=10`,
      { headers },
    )
    await requireGitHubSuccess(runsResponse, 'Workflow verification')
    const payload = (await runsResponse.json()) as {
      workflow_runs?: Array<{
        id?: unknown
        html_url?: unknown
        created_at?: unknown
        event?: unknown
        head_branch?: unknown
      }>
    }
    const run = payload.workflow_runs?.find((candidate) => {
      const createdAt =
        typeof candidate.created_at === 'string'
          ? Date.parse(candidate.created_at)
          : Number.NaN
      return (
        typeof candidate.id === 'number' &&
        typeof candidate.html_url === 'string' &&
        candidate.event === 'workflow_dispatch' &&
        candidate.head_branch === 'main' &&
        Number.isFinite(createdAt) &&
        createdAt >= dispatchedAt - 5_000
      )
    })
    if (run && typeof run.id === 'number' && typeof run.html_url === 'string') {
      return { runId: run.id, htmlUrl: run.html_url }
    }
  }

  fail(
    `GitHub accepted the dispatch but no matching workflow run appeared after ${attempts} verification attempts. Check ${WORKFLOW_WEB_URL}.`,
  )
}

async function main() {
  const { values } = parseArgs({
    options: {
      commit: { type: 'string' },
      version: { type: 'string' },
      'qualification-run-id': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    log(
      'Usage: bun cli/scripts/release.ts --commit <full-versioned-sha> --version <version> --qualification-run-id <successful-run>',
    )
    return
  }
  const inputs = validateReleaseInputs({
    release_commit: values.commit ?? '',
    release_version: values.version ?? '',
    qualification_run_id: values['qualification-run-id'] ?? '',
  })
  const token = getGitHubToken(process.env)

  log('Initiating qualified release...')
  log(`Date: ${formatTimestamp()}`)
  log(`Version: ${inputs.release_version}; commit: ${inputs.release_commit}`)

  const run = await triggerWorkflow(inputs, { token })
  log(`Release workflow verified: run ${run.runId}`)
  log(`Monitor progress at: ${run.htmlUrl || RELEASE_ACTIONS_URL}`)
}

if (require.main === module) {
  main().catch((error) => {
    console.error(
      `Release failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exitCode = 1
  })
}
