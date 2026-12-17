import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'

export function validateQualificationRun(
  run: Record<string, unknown>,
  expected: {
    runId: string
    commit: string
    workflowId?: string
    workflowPath?: string
    repository: string
  },
) {
  assert(
    /^[1-9][0-9]*$/.test(expected.runId) &&
      (expected.workflowId !== undefined
        ? /^[1-9][0-9]*$/.test(expected.workflowId)
        : Boolean(expected.workflowPath)) &&
      (expected.workflowPath === undefined ||
        /^\.github\/workflows\/[a-z0-9-]+\.yml$/.test(expected.workflowPath)),
    'Select an explicit qualification run and a protected qualification workflow ID or concrete workflow path',
  )
  assert(
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expected.commit),
    'Select a full final release commit',
  )
  const repository = run.repository as { full_name?: string } | undefined
  const headRepository = run.head_repository as
    { full_name?: string } | undefined
  assert(
    String(run.id) === expected.runId &&
      (expected.workflowId === undefined ||
        String(run.workflow_id) === expected.workflowId) &&
      (expected.workflowPath === undefined ||
        run.path === expected.workflowPath) &&
      run.head_sha === expected.commit &&
      run.status === 'completed' &&
      run.conclusion === 'success' &&
      run.event === 'workflow_dispatch' &&
      repository?.full_name === expected.repository &&
      headRepository?.full_name === expected.repository,
    'Qualification must be a successful manually admitted run of the protected workflow on the exact release commit in this repository',
  )
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        'run-id': { type: 'string' },
        commit: { type: 'string' },
        'workflow-id': { type: 'string' },
        'workflow-path': { type: 'string' },
        repository: { type: 'string' },
      },
    })
    assert(
      values['run-id'] &&
        values.commit &&
        (values['workflow-id'] || values['workflow-path']) &&
        values.repository &&
        process.env.GH_TOKEN,
      'Missing qualification run, final commit, protected workflow ID, repository or GitHub read token',
    )
    assert(
      /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(values.repository),
      'Invalid qualification repository',
    )
    const response = await fetch(
      `https://api.github.com/repos/${values.repository}/actions/runs/${values['run-id']}`,
      {
        headers: {
          Authorization: `Bearer ${process.env.GH_TOKEN}`,
          Accept: 'application/vnd.github+json',
        },
      },
    )
    assert(response.ok, `Qualification run lookup failed (${response.status})`)
    validateQualificationRun(
      (await response.json()) as Record<string, unknown>,
      {
        runId: values['run-id'],
        commit: values.commit,
        workflowId: values['workflow-id'],
        workflowPath: values['workflow-path'],
        repository: values.repository,
      },
    )
  } catch (error) {
    console.error(
      `[qualification-run] ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exitCode = 1
  }
}
