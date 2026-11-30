// Runs in a fresh Node consumer, against the package export map (not SDK source).
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import languageProbe from './packed-language-assets-probe.cjs'

const model = 'qwen3:8b'
const selection = `local/${model}`
const baseURL = 'http://127.0.0.1:11434/v1'
const rootRole = 'base2'
const reviewRole = 'code-reviewer'
const missingRoute = 'route:p73-missing-review'
const noModel = id => `No model configured for agent '${id}'. Run /setup or set defaultModel (or agents['${id}']) in your openbuff.json.`
const noRoute = `Named provider route '${missingRoute}' is not configured. Define it in routes or choose a configured model.`
const readJson = file => JSON.parse(readFileSync(file, 'utf8'))

function hostInputs(cwd, home, projectConfig) {
  return {
    environment: { OPENBUFF_TELEMETRY: '0', DO_NOT_TRACK: '1', OPENBUFF_PROCESS_SUPERVISION: '0' },
    platform: process.platform,
    invocationCwd: cwd,
    projectRoot: cwd,
    home: { kind: 'path', path: home },
    globals: { kind: 'disabled' },
    selection: { kind: 'discover' },
    trust: { ancestorConfig: false, projectReadableRoots: false, projectConfig },
  }
}

function capture(sdk, inputs) {
  const result = sdk.loadHostConfigSnapshot({ inputs, fs: sdk.nodeConfigReadFs })
  assert.equal(result.status, 'complete', result.cause)
  const loaded = sdk.getCapturedProviderConfig(result.snapshot)
  assert.deepEqual(loaded.diagnostics ?? [], [])
  assert.equal(loaded.projectTrust?.status, inputs.trust.projectConfig)
  return loaded
}

function assertLocallyRouted(sdk, loadedConfig, agentId) {
  const resolved = sdk.resolveConfiguredAgentModelConfig({ loadedConfig, agentId })
  assert.equal(resolved.model, selection, `${agentId} should select the copied local default`)
  const mapping = sdk.resolveConfiguredProviderModel({ model: resolved.model, loadedConfig, env: {}, credentialStoreDir: null })
  assert.equal(mapping?.providerId, 'local', agentId)
  assert.equal(mapping.providerModel, model, agentId)
  assert.equal(mapping.provider.baseURL, baseURL, agentId)
  assert.equal(mapping.apiKey, undefined, agentId)
}

async function checkHooks(sdk, trusted, untrusted, trustedInputs, untrustedInputs) {
  const cwd = trustedInputs.projectRoot
  const launches = []
  const probe = async (loaded, hostConfiguration, file) => {
    const host = sdk.createDirectHostExecution({
      cwd,
      hostConfiguration,
      limit: { kind: 'finite', durationMs: 10_000 },
      spawn: () => assert.fail('The copied-config admission probe must not spawn a process'),
    })
    assert.equal(host.ok, true, host.cause)
    const result = await sdk.ToolHelpers.runFileChangeHooks({
      cwd,
      files: [file],
      capturedConfiguration: {
        fileChangeHooks: loaded.config.fileChangeHooks,
        autoFileChangeHooks: loaded.config.autoFileChangeHooks,
      },
      executionContext: host.value.executionContext,
      // Record selection at the launch seam; no copied project command runs.
      runCommand: async ({ command, cwd: launchCwd }) => {
        launches.push({ command, cwd: launchCwd })
        return [{ type: 'json', value: { command, exitCode: 0 } }]
      },
    })
    assert.equal(result.length, 1)
    assert.equal(result[0].type, 'json')
    return result[0].value
  }

  assert.equal(trusted.config.autoFileChangeHooks, false)
  const count = trusted.config.fileChangeHooks.length
  assert(count > 0)
  assert.deepEqual(untrusted.config.fileChangeHooks, [])
  const gated = untrusted.projectTrust?.gated?.filter(item => item.kind === 'fileChangeHooks')
  assert.equal(gated?.length, count, 'Project trust must account for every withheld hook')
  assert.deepEqual(await probe(untrusted, untrustedInputs, 'sdk/src/index.ts'), [{
    validationStatus: 'no_hooks_configured',
    message: 'No configured file-change hooks ran.',
    changedFiles: ['sdk/src/index.ts'],
  }])
  assert.deepEqual(await probe(trusted, trustedInputs, 'README.md'), [{
    validationStatus: 'hooks_skipped',
    message: 'Configured file-change hooks were skipped because none matched the changed files.',
    configuredHookCount: count,
    changedFiles: ['README.md'],
  }])
  assert.deepEqual(launches, [])
  const matched = await probe(trusted, trustedInputs, 'sdk/src/index.ts')
  const command = 'cd sdk && bun run typecheck'
  assert.deepEqual(launches, [{ command, cwd }])
  assert.equal(matched.length, 1)
  assert.equal(matched[0].hookName, 'typecheck-sdk')
  assert.equal(matched[0].executionStatus?.kind, 'exited')
  assert.equal(matched[0].executionStatus?.exitCode, 0)
  return { configured: count, untrustedSelected: 0, unmatchedSelected: 0, trustedSelected: ['typecheck-sdk'], executedCommands: 0 }
}

function reply(content, toolCall = false) {
  const packet = (delta, finishReason) => `data: ${JSON.stringify({
    id: 'p73-fixture', object: 'chat.completion.chunk', model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`
  return new Response(
    packet({ role: 'assistant', ...content }, null) +
    packet({}, toolCall ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

async function checkDelegation(sdk, inputs, wrongRoute) {
  const requests = []
  const events = []
  const rootMarker = 'P73-ROUTING-ROOT'
  const childMarker = 'P73-ROUTING-CHILD'
  const childText = 'P73 child reached the copied local route.'
  const previousFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    requests.push('unexpected')
    assert.equal(input instanceof Request ? input.url : String(input), `${baseURL}/chat/completions`)
    assert.equal(init.method, 'POST')
    assert.equal(new Headers(init.headers).get('authorization'), null)
    const request = JSON.parse(init.body)
    assert.equal(request.model, model)
    const messages = JSON.stringify(request.messages)
    if (messages.includes(childMarker)) {
      assert.equal(wrongRoute, false, 'The unroutable child must not reach inference or borrow its parent route')
      requests[requests.length - 1] = reviewRole
      return reply({ content: childText })
    }
    assert(messages.includes(rootMarker))
    requests[requests.length - 1] = rootRole
    if (request.messages.some(({ role }) => role === 'tool')) {
      if (wrongRoute) {
        const toolResult = request.messages.find(({ role }) => role === 'tool')
        assert.deepEqual(JSON.parse(toolResult.content).map(({ agentType, spawnIndex, value }) => [agentType, spawnIndex, value.errorCode]),
          [[reviewRole, 0, 'child_route_unavailable']])
      } else assert(messages.includes(childText))
      return reply({ content: 'P73 root finished.' })
    }
    assert(request.tools?.some(({ function: tool }) => tool.name === 'spawn_agents'))
    return reply({ tool_calls: [{ index: 0, id: 'p73-spawn', type: 'function', function: {
      name: 'spawn_agents', arguments: JSON.stringify({ agents: [{ agent_type: reviewRole }] }),
    } }] }, true)
  }
  try {
    const result = await new sdk.OpenbuffClient({
      cwd: inputs.projectRoot,
      hostConfiguration: inputs,
      harnessStateDir: join(inputs.projectRoot, 'harness'),
      projectFiles: {}, knowledgeFiles: {}, userKnowledgeFiles: {}, repositoryIntelligence: false,
      runTimeoutMs: 10_000,
      handleEvent: event => events.push(event),
    }).run({
      agent: {
        id: rootRole, displayName: 'Copied config root fixture', systemPrompt: rootMarker,
        toolNames: ['spawn_agents'], spawnableAgentToolMode: 'generic', spawnableAgents: [reviewRole],
      },
      agentDefinitions: [{ id: reviewRole, displayName: 'Copied config child fixture', systemPrompt: childMarker }],
      prompt: 'Probe copied configuration routing.',
    })
    const spawns = events.filter(event => event.type === 'tool_call' && event.toolName === 'spawn_agents')
    const children = events.filter(event => event.type === 'subagent_finish')
    if (wrongRoute) {
      // The root's independent route is still usable. The child must be
      // rejected before its own inference and retain the correlated failure.
      assert.equal(result.runOutcome?.termination, 'completed', JSON.stringify(result.output))
      assert.deepEqual(requests, [rootRole, rootRole])
      assert.equal(spawns.length, 1)
      assert.equal(children.length, 0, 'A preflight refusal must not launch a child')
      const response = events.find(event => event.type === 'tool_result' && event.toolCallId === spawns[0].toolCallId)
      const [member] = response?.output[0]?.value ?? []
      assert.equal(member?.agentType, reviewRole)
      assert.equal(member?.spawnIndex, 0)
      assert.deepEqual(member.value, {
        status: 'rejected', errorCode: 'child_route_unavailable',
        errorMessage: 'The selected child model/provider route is unavailable. Configure a supported route for this agent.',
      })
      return { requests, termination: result.runOutcome.termination, rejectedChild: member.value }
    }
    assert.equal(result.runOutcome?.termination, 'completed', JSON.stringify(result.output))
    assert.deepEqual(requests, [rootRole, reviewRole, rootRole])
    assert.equal(spawns.length, 1)
    assert.equal(children.length, 1)
    const child = children[0]
    assert.equal(child.agentType, reviewRole)
    assert.equal(child.spawnToolCallId, spawns[0].toolCallId)
    assert.equal(child.spawnIndex, 0)
    assert.equal(child.runOutcome?.termination, 'completed')
    return { requests, termination: child.runOutcome.termination }
  } finally {
    globalThis.fetch = previousFetch
  }
}

async function checkCopiedConfig(sdk, template, home, roles) {
  assert(roles.includes(rootRole) && roles.includes(reviewRole) && roles.includes('file-lister'), 'Missing required route subjects')
  mkdirSync(home)
  const makeCase = (name, change) => {
    const cwd = join(home, name)
    cpSync(template, cwd, { recursive: true })
    if (change) {
      const file = join(cwd, 'openbuff.d/routes.json')
      const routes = readJson(file)
      change(routes)
      writeFileSync(file, JSON.stringify(routes, null, 2))
    }
    return hostInputs(cwd, home, 'trusted')
  }
  const inputs = makeCase('baseline')
  const loaded = capture(sdk, inputs)
  assert.deepEqual([...loaded.sourceFilePaths].sort(), [
    'openbuff.json', 'openbuff.d/hooks.json', 'openbuff.d/indexing.json',
    'openbuff.d/providers.json', 'openbuff.d/routes.json',
  ].map(file => join(inputs.projectRoot, file)).sort())
  assert.equal(loaded.config.indexing.enabled, true)
  assert.equal(loaded.config.indexing.semantic.enabled, false)
  for (const id of roles) assertLocallyRouted(sdk, loaded, id)
  const attempts = route => sdk.resolveProviderRoutePlan({ model: `route:${route}`, loadedConfig: loaded }).candidates
  assert.deepEqual(attempts('example-gpt-5-5').map(({ target }) => [target.provider, target.model, target.api, target.account]), [
    ['openai', 'gpt-5.5', 'responses', 'primary'], ['openai', 'gpt-5.5', 'responses', 'secondary'],
    ['pioneer', 'gpt-5.5', undefined, 'gateway'],
  ])
  assert.deepEqual(attempts('example-go-kimi-k3').map(({ target, quotaKey }) => [target.provider, target.model, target.api, target.account, quotaKey]), [
    ['opencode-go-current', 'kimi-k3', 'responses', 'subscription', 'quota:opencode-go-subscription'],
    ['opencode-go-current', 'kimi-k3', 'chat-completions', 'subscription', 'quota:opencode-go-subscription'],
    ['opencode-go-anthropic', 'kimi-k3', undefined, 'subscription', 'quota:opencode-go-subscription'],
  ])

  // The preflight checks the child independently while the root is still ready.
  const missing = capture(sdk, makeCase('missing-child-selection', routes => {
    delete routes.defaultModel
    delete routes.agents[reviewRole]
    routes.modes = { default: selection }
  }))
  assertLocallyRouted(sdk, missing, rootRole)
  assert.throws(() => sdk.resolveConfiguredAgentModelConfig({ agentId: reviewRole, loadedConfig: missing }), { message: noModel(reviewRole) })
  const wrongInputs = makeCase('wrong-child-route', routes => { routes.agents[reviewRole] = missingRoute })
  const wrong = capture(sdk, wrongInputs)
  assertLocallyRouted(sdk, wrong, rootRole)
  assertLocallyRouted(sdk, wrong, 'general-agent')
  const wrongModel = sdk.resolveConfiguredAgentModelConfig({ agentId: reviewRole, loadedConfig: wrong }).model
  assert.equal(wrongModel, missingRoute)
  assert.throws(() => sdk.resolveProviderRoutePlan({ model: wrongModel, loadedConfig: wrong }), {
    code: 'provider_configuration', message: noRoute,
  })

  const untrustedInputs = hostInputs(inputs.projectRoot, home, 'untrusted')
  const untrusted = capture(sdk, untrustedInputs)
  assert.equal(untrusted.config.providers.openai, undefined, 'A project cannot grant itself credential-bearing providers')
  assert.throws(() => sdk.resolveConfiguredAgentModelConfig({ agentId: rootRole, loadedConfig: untrusted }), { message: noModel(rootRole) })
  const hooks = await checkHooks(sdk, loaded, untrusted, inputs, untrustedInputs)
  return {
    routedRoles: roles.length,
    preflight: { missingChildSelection: noModel(reviewRole), wrongChildRoute: { code: 'provider_configuration', message: noRoute } },
    baseline: await checkDelegation(sdk, inputs, false),
    wrongRoute: await checkDelegation(sdk, wrongInputs, true),
    hooks,
  }
}

async function main() {
  const [mode, template, home, rolesPath, parserProject, rowsPath] = process.argv.slice(2)
  assert(mode === 'cjs' || mode === 'esm')
  const consumer = dirname(fileURLToPath(import.meta.url))
  const require = createRequire(import.meta.url)
  const entry = mode === 'cjs' ? require.resolve('@openbuff/sdk') : fileURLToPath(import.meta.resolve('@openbuff/sdk'))
  const expected = join(consumer, 'node_modules/@openbuff/sdk/dist', `index.${mode === 'cjs' ? 'cjs' : 'mjs'}`)
  assert.equal(entry, expected)
  assert.equal(realpathSync(entry), expected)
  const unexpectedFetch = []
  globalThis.fetch = async () => {
    unexpectedFetch.push('attempted')
    throw new Error('Non-scripted fetch forbidden by the packed SDK probe')
  }
  const sdk = mode === 'cjs' ? require('@openbuff/sdk') : await import('@openbuff/sdk')
  const copiedConfig = await checkCopiedConfig(sdk, template, home, readJson(rolesPath))
  const assets = await languageProbe.observeHealthyLanguageAssets(sdk, parserProject, readJson(rowsPath))
  languageProbe.assertHealthyLanguageAssets(assets)
  assert.deepEqual(unexpectedFetch, [])
  console.log('P73_PACKED ' + JSON.stringify({ mode, entry, runtime: process.version, copiedConfig,
    parsedLanguages: assets.rows.map(row => row.extension), parsedFiles: assets.coverage.parsedFiles }))
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(error); process.exitCode = 1 })
}
