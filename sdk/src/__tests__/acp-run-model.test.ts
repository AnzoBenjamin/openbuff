import { expect, test } from 'bun:test'
import { AcpRemoteBackend } from '../client/acp-client'

test('remote ACP refuses an unnegotiated per-run model before opening its transport', async () => {
  const backend = new AcpRemoteBackend({
    kind: 'socket',
    socketPath: '/never-connect-run-model',
    token: 'fixture',
  })
  try {
    const result = await backend.run({
      agent: 'base2',
      prompt: 'Must not run a different model',
      model: 'provider/selected',
    })
    expect(result.output).toMatchObject({
      type: 'error',
      message: expect.stringContaining('model'),
    })
    expect(result.runOutcome).toMatchObject({
      termination: 'failed',
      cause: { code: 'remote_model_override_unavailable' },
    })
  } finally {
    await backend.close()
  }
})

test('remote ACP refuses exact resume, images, and prompt parameters before transport setup', async () => {
  const backend = new AcpRemoteBackend({
    kind: 'socket', socketPath: '/never-connect-run-input', token: 'fixture',
  })
  try {
    for (const [options, code] of [
      [{ resumeInterruptedTurn: true }, 'remote_exact_resume_unavailable'],
      [{ content: [{ type: 'image', image: 'AAAA', mediaType: 'image/png' }] }, 'remote_prompt_content_unavailable'],
      [{ params: { important: true } }, 'remote_prompt_content_unavailable'],
    ] as const) {
      const result = await backend.run({
        agent: 'base2', prompt: 'Must not start a new or altered turn',
        ...(options as Partial<Parameters<AcpRemoteBackend['run']>[0]>),
      })
      expect(result.runOutcome).toMatchObject({
        termination: 'failed', cause: { code },
      })
    }
  } finally {
    await backend.close()
  }
})
