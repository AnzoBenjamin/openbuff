import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

// Run with the freshly compiled CLI in a private Linux network namespace.
const cli = process.env.OPENBUFF_B33_CLI
const evidence = process.argv[2]
assert(cli && path.isAbsolute(cli) && evidence && path.isAbsolute(evidence))
assert(process.env.B33_OUTSIDE_NETNS && process.env.B33_OUTSIDE_NETNS !== readlinkSync('/proc/self/ns/net'), 'Use a private user/network namespace.')
const network = Bun.spawnSync(['/usr/bin/ip', '-j', 'link', 'show'])
assert.equal(network.exitCode, 0)
assert.deepEqual(JSON.parse(network.stdout.toString()).map((link: { ifname: string }) => link.ifname), ['lo'])
mkdirSync(evidence, { mode: 0o700 })
const scratch = mkdtempSync('/tmp/ob-b33-render-')
const project = path.join(scratch, 'project')
const home = path.join(scratch, 'home')
mkdirSync(path.join(project, '.agents'), { recursive: true, mode: 0o700 })
mkdirSync(home, { mode: 0o700 })
const pane = 'render'
const server = `ob-b33-${randomUUID().slice(0, 8)}`
const model = 'b33-render'
const toolId = 'call_live_b33_render'
const label = 'Open B33 local evidence'
const verified = 'B33 live button mount acknowledged'
let requests = 0
let sawAck = false
let error: string | undefined
const provider = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  try {
    assert.equal(new URL(request.url).pathname, '/v1/chat/completions')
    const body = await request.json() as { model: string; tools: Array<{ function: { name: string } }>; messages: Array<{ role: string; tool_call_id?: string; content: string }> }
    const n = ++requests
    assert.equal(body.model, model)
    assert(body.tools.some(tool => tool.function.name === 'render_ui'))
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({
      id: `chatcmpl-b33-render-${n}`, object: 'chat.completion.chunk', created: 0, model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`
    const widget = { type: 'button', text: label, link: 'https://example.invalid/b33' }
    // render_ui alone is non-step-ending. An owned, read-only file tool
    // makes the provider see the resulting live receipt on the next step.
    const initial = chunk({ role: 'assistant', tool_calls: [
      { index: 0, id: toolId, type: 'function', function: { name: 'render_ui', arguments: JSON.stringify({ widget }) } },
      { index: 1, id: 'call_live_b33_read', type: 'function', function: { name: 'read_files', arguments: JSON.stringify({ paths: ['fixture-mark.txt'] }) } },
    ] }, null) + chunk({}, 'tool_calls')
    if (n > 1) {
      const toolResult = body.messages.find(message => message.role === 'tool' && message.tool_call_id === toolId)
      assert(toolResult, 'Missing live render_ui tool result')
      const receipt = JSON.parse(toolResult.content)
      appendFileSync(path.join(evidence, 'render-result.ndjson'), JSON.stringify(receipt) + '\n', { mode: 0o600 })
      assert.equal(receipt.status, 'rendered')
      sawAck = true
    }
    return new Response((n === 1 ? initial : chunk({ role: 'assistant', content: verified }, null) + chunk({}, 'stop')) + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  } catch (failure) {
    error = String(failure)
    return Response.json({ error: { message: error } }, { status: 400 })
  }
} })
const config = path.join(scratch, 'provider.json')
writeFileSync(config, JSON.stringify({
  defaultModel: `fixture/${model}`, indexing: { enabled: false }, autoFileChangeHooks: false,
  providers: { fixture: { type: 'openai-compatible', baseURL: `${provider.url.origin}/v1`, models: [model], compatibility: { supportsTools: true, includeUsage: false }, defaultCapabilities: { context: { windowTokens: 32000 } } } },
}), { mode: 0o600 })
writeFileSync(path.join(project, 'fixture-mark.txt'), 'An owned marker, not browser evidence.\n')
writeFileSync(path.join(project, '.agents/base2.ts'), `export default ${JSON.stringify({
  id: 'base2', displayName: 'Local B33 widget fixture', model: `fixture/${model}`, toolNames: ['render_ui', 'read_files'], systemPrompt: 'Render the requested button then report its result.', includeMessageHistory: false,
})}\n`)
const env = {
  PATH: '/usr/bin:/bin', HOME: home, TMPDIR: scratch, LANG: 'C.UTF-8', TERM: 'xterm-256color',
  XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home, XDG_RUNTIME_DIR: home,
  OPENBUFF_CONFIG_DIR: home, OPENBUFF_PROVIDER_CONFIG: config, OPENBUFF_TELEMETRY: '0', DO_NOT_TRACK: '1',
  OPENAI_API_KEY: 'synthetic-render-fixture-no-provider-key', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
}
const tmux = (...args: string[]) => Bun.spawnSync(['/usr/bin/tmux', '-L', server, '-f', '/dev/null', ...args], { cwd: project, env })
let screen = ''
try {
  const argv = [cli, '--cwd', project, '--trust-project-agents', 'Show the local B33 test link widget.']
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
  const launched = tmux('new-session', '-d', '-x', '132', '-y', '38', '-s', pane, '-c', project, `exec ${argv.map(quote).join(' ')}`)
  assert.equal(launched.exitCode, 0, launched.stderr.toString())
  writeFileSync(path.join(evidence, 'invocation.json'), JSON.stringify({ argv, cwd: project, netns: readlinkSync('/proc/self/ns/net'), environmentKeys: Object.keys(env), tmuxServer: server }, null, 2))
  for (let tries = 0; tries < 160 && !error; tries++) {
    const captured = tmux('capture-pane', '-t', pane, '-p', '-J', '-S', '-140')
    if (captured.exitCode !== 0) break
    screen = captured.stdout.toString()
    if (sawAck && screen.includes(label) && screen.includes(verified)) break
    await Bun.sleep(130)
  }
  assert(!error, error)
  assert(sawAck && screen.includes(label) && screen.includes(verified), 'The installed TUI and model did not both observe the committed widget.')
  console.log('Installed TUI button mount and rendered acknowledgement passed.')
} finally {
  writeFileSync(path.join(evidence, 'pane.txt'), screen)
  writeFileSync(path.join(evidence, 'result.json'), JSON.stringify({ requests, sawAck, visibleWidget: screen.includes(label), visibleAcknowledgement: screen.includes(verified), error }, null, 2))
  tmux('kill-server')
  provider.stop(true)
  rmSync(scratch, { recursive: true, force: true })
}
