import { expect, test } from 'bun:test'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { bundledAgents } from '../../../cli/src/agents/bundled-agents.generated'
import { OpenbuffClient } from '../client'
import {
  silentLogger,
  startFakeLlmServer,
  type OpenAiFixtureReply,
} from './fixtures/fake-llm-server'
import type {
  PrintModeEvent,
  PrintModeSubagentStart,
  PrintModeToolResult,
} from '@codebuff/common/types/print-mode'

const enabled = process.env.OPENBUFF_TEST_SHIPPED_CARGO === '1'
const candidateEntry = process.env.OPENBUFF_PACKED_LIFECYCLE_ENTRY
const TestedClient: typeof OpenbuffClient = candidateEntry
  ? (await import(candidateEntry)).OpenbuffClient
  : OpenbuffClient
const root = 'packages/nested-crate'
const source = `${root}/src/lib.rs`
const rootSource = 'src/lib.rs'
const repositoryBytes = 'pub fn repository_root() -> u32 { 99 }\n'
const baseline = 'pub fn value() -> u32 {\n    1\n}\n'
const context = 'compiler-source-context '.repeat(300).trimEnd()
const broken = `pub fn value() -> u32 {\n    "wrong" // ${context}\n}\n`
const fixed = `pub fn value() -> u32 {\n    2 // ${context}\n}\n`
const clippy =
  'cargo clippy --all-targets --all-features --message-format=json -- -D warnings'
const prompt = `Change ${source} so value returns 2. Keep ${rootSource}, manifests and the protected integration test unchanged. Use compiler validation and independent review.`
const tool = (
  name: string,
  input: Record<string, unknown> = {},
): OpenAiFixtureReply => ({ tool: name, input })
const value = (event: PrintModeToolResult) =>
  event.output.flatMap((part) => (part.type === 'json' ? [part.value] : []))

// The provider is scripted; file reads/edits, hook selection, Cargo/clippy,
// runtime joins, source-scope admission and reviewer read receipts are real.
for (const scenario of [
  'repair',
  'source-cited-noop',
  'unrelated-write-denied',
] as const) {
  test.skipIf(!enabled)(
    `shipped nested Cargo handoff: ${scenario}`,
    async () => {
      expect(Bun.which('cargo')).toBeString()
      expect(Bun.which('cargo-clippy')).toBeString()
      const temp = realpathSync(
        mkdtempSync(path.join(tmpdir(), 'openbuff-shipped-cargo-')),
      )
      const cwd = path.join(temp, 'repo')
      const events: PrintModeEvent[] = []
      const errors: string[] = []
      const requests = new Map<string, number>()
      const launches: { command: string; cwd: string | undefined }[] = []
      const abort = new AbortController()
      let findingId: string | undefined
      let issuedNoop = false
      let offeredRootWrite = false
      const observedDenialNotices: string[] = []
      let reviewedFingerprint: string | undefined
      const server = startFakeLlmServer({
        openAiReply(request) {
          const model = String(request.body.model)
          const step = requests.get(model) ?? 0
          requests.set(model, step + 1)
          const messages = (request.body.messages ?? []) as {
            role: string
            content: unknown
          }[]
          const user = JSON.stringify(
            messages.filter((message) => message.role === 'user'),
          )
          const evidence = JSON.stringify(
            messages.filter((message) => message.role === 'tool'),
          )
          const names = (
            (request.body.tools ?? []) as { function: { name: string } }[]
          ).map((item) => item.function.name)
          try {
            let reply: OpenAiFixtureReply
            if (model === 'root' && step === 0)
              reply = tool('spawn_agents', {
                agents: [
                  {
                    agent_type: 'editor',
                    prompt: `## Requirements\n- Return 2 from value.\n## Target files\n- ${source}\n## Constraints/non-goals\n- Change only the selected Rust source; do not run commands.\n## Patterns\n- Preserve the public function.\n## Risks\n- Do not change root or protected files.`,
                  },
                ],
              })
            else if (model === 'editor' && step === 0)
              reply = tool('read_files', { paths: [source] })
            else if (model === 'editor' && step === 1) {
              expect(evidence).toContain('pub fn value()')
              reply = tool('edit_transaction', {
                edits: [
                  {
                    type: 'str_replace',
                    path: source,
                    replacements: [
                      { oldString: baseline.trim(), newString: broken.trim() },
                    ],
                  },
                ],
              })
            } else if (model === 'editor' && step === 2)
              reply = {
                text: 'Attempted the scoped source change; validation is owned by the parent.',
              }
            else if (model === 'repair-editor' && step === 0) {
              expect(user).toContain('E0308')
              expect(user).toContain(source)
              expect(user).toContain('host-cargo-json')
              expect(user).not.toContain('compiler-message')
              findingId = user.match(/VF-[a-f0-9]{16}/)?.[0]
              expect(findingId).toBeString()
              expect(names).not.toContain('run_terminal_command')
              reply = tool('read_files', { paths: [source] })
            } else if (model === 'repair-editor' && step === 1) {
              expect(evidence).toContain('wrong')
              if (scenario === 'source-cited-noop') {
                issuedNoop = true
                reply = {
                  text: `<editor_noop>${JSON.stringify([
                    {
                      findingId,
                      path: source,
                      quote: 'pub fn value() -> u32 {',
                      reason:
                        'Fixture child asserts this is already satisfied.',
                    },
                  ])}</editor_noop>`,
                }
              } else {
                offeredRootWrite = scenario === 'unrelated-write-denied'
                reply = tool('edit_transaction', {
                  edits: [
                    {
                      type: 'str_replace',
                      path: scenario === 'repair' ? source : rootSource,
                      replacements: [
                        {
                          oldString: scenario === 'repair' ? '"wrong"' : '99',
                          newString: '2',
                        },
                      ],
                    },
                  ],
                })
              }
            } else if (
              model === 'repair-editor' &&
              step === 2 &&
              scenario === 'repair'
            ) {
              expect(evidence).toContain('file_mutation_result')
              reply = {
                text: 'Repaired the compiler error in the selected file.',
              }
            } else if (
              model === 'repair-editor' &&
              scenario === 'unrelated-write-denied' &&
              step >= 2 &&
              step <= 5
            ) {
              // Admission failures can be model-visible user notices rather than
              // tool results. Do not repeat the refused edit during idle nudges.
              const notice = messages
                .filter((message) => message.role === 'user')
                .map((message) => JSON.stringify(message.content))
                .findLast((content) =>
                  content.includes(
                    'filesystem_write_scope_denied: No edits applied. edits[0].path is outside the admitted write scope',
                  ),
                )
              expect(notice).toBeString()
              observedDenialNotices.push(notice!)
              reply = {
                text: 'The root endpoint is outside my writable scope. The diagnosed source remains unresolved; no more edits will be attempted.',
              }
            } else if (model === 'review-triage')
              reply = tool('set_output', {
                schemaVersion: 1,
                family: 'review-impact',
                assessed: [],
                recommendations: [],
              })
            else if (model === 'code-reviewer' && step === 0) {
              expect(scenario).toBe('repair')
              expect(user).toContain(source)
              expect(user).toContain(
                createHash('sha256').update(fixed).digest('hex'),
              )
              reviewedFingerprint = user.match(
                /Snapshot fingerprint \(echo exactly\): (v3:[a-f0-9]{64})/,
              )?.[1]
              expect(reviewedFingerprint).toBeString()
              reply = tool('read_files', { paths: [source] })
            } else if (model === 'code-reviewer' && step === 1) {
              expect(evidence).toContain('compiler-source-context')
              reply = tool('set_output', {
                schemaVersion: 1,
                family: 'reviewer',
                verdict: 'LOOKS_GOOD',
                snapshotFingerprint: reviewedFingerprint,
                reviewedFiles: [source],
                findings: [],
                coverage: 'n/a',
                dimensions: {
                  correctness: 'pass',
                  security: 'pass',
                  tests: 'not_applicable',
                  apiCompatibility: 'pass',
                  performance: 'not_applicable',
                },
                requirementCoverage: [
                  {
                    requirement: prompt,
                    status: 'satisfied',
                    evidence: [
                      `Read exact final bytes of ${source}; ordinary Cargo hooks passed. This is not qualified candidate execution.`,
                    ],
                  },
                ],
              })
            } else if (model === 'root' && step > 0 && step < 5)
              reply = {
                text: 'Awaiting the parent validation and review outcome.',
              }
            else throw new Error(`Unexpected ${model} request ${step}`)
            if ('tool' in reply) expect(names).toContain(reply.tool)
            return reply
          } catch (error) {
            errors.push(`${model}:${step}: ${String(error)}`)
            abort.abort()
            return { text: 'Fixture refused unexpected provider activity.' }
          }
        },
      })
      const originalFetch = globalThis.fetch
      const endpoint = `${server.baseURL}/v1/chat/completions`
      globalThis.fetch = Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input)
          if (url !== endpoint)
            throw new Error('Fixture refused non-owned network endpoint')
          return originalFetch(input, { ...init, redirect: 'error' })
        },
        {
          preconnect() {
            throw new Error('Fixture forbids preconnect')
          },
        },
      )
      try {
        mkdirSync(path.join(cwd, root, 'src'), { recursive: true })
        mkdirSync(path.join(cwd, root, 'tests'))
        mkdirSync(path.join(cwd, 'src'))
        writeFileSync(path.join(cwd, source), baseline)
        writeFileSync(path.join(cwd, rootSource), repositoryBytes)
        writeFileSync(
          path.join(cwd, 'Cargo.toml'),
          '[package]\nname="repository_root"\nversion="0.1.0"\nedition="2021"\n',
        )
        writeFileSync(
          path.join(cwd, 'package.json'),
          '{"scripts":{"typecheck":"exit 72"}}\n',
        )
        const manifest =
          '[package]\nname="nested_lifecycle"\nversion="0.1.0"\nedition="2021"\n'
        writeFileSync(path.join(cwd, root, 'Cargo.toml'), manifest)
        writeFileSync(
          path.join(cwd, root, 'Cargo.lock'),
          '# This file is automatically @generated by Cargo.\n# It is not intended for manual editing.\nversion = 4\n\n[[package]]\nname = "nested_lifecycle"\nversion = "0.1.0"\n',
        )
        const protectedBytes =
          '#[test]\nfn protected_contract() {\n    assert_eq!(nested_lifecycle::value(), 2);\n}\n'
        writeFileSync(
          path.join(cwd, root, 'tests/protected.rs'),
          protectedBytes,
        )
        writeFileSync(path.join(cwd, '.gitignore'), 'target/\n.openbuff/\n')
        const environment = {
          PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
          CARGO_NET_OFFLINE: 'true',
          CARGO_HOME: path.join(temp, 'cargo-home'),
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          OPENBUFF_PROCESS_SUPERVISION: '0',
          OPENBUFF_TELEMETRY: '0',
          DO_NOT_TRACK: '1',
        }
        mkdirSync(environment.CARGO_HOME)
        const git = (...args: string[]) =>
          execFileSync('git', args, { cwd, env: environment, encoding: 'utf8' })
        git('init', '--quiet', '--template=')
        git('add', '.')
        git(
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          '-c',
          'commit.gpgSign=false',
          'commit',
          '-qm',
          'fixture baseline',
        )
        const models = [
          'root',
          'editor',
          'repair-editor',
          'code-reviewer',
          'review-triage',
        ]
        const config = path.join(temp, 'config.json')
        writeFileSync(
          config,
          JSON.stringify({
            defaultModel: 'fixture/root',
            agents: {
              base2: 'fixture/root',
              ...Object.fromEntries(
                models.slice(1).map((model) => [model, `fixture/${model}`]),
              ),
            },
            providers: {
              fixture: {
                type: 'openai-compatible',
                baseURL: `${server.baseURL}/v1`,
                models,
              },
            },
            indexing: { enabled: false },
            autoFileChangeHooks: true,
            fileChangeHooks: [],
          }),
        )
        expect(typeof bundledAgents.base2.handleSteps).toBe('string')
        const result = await new TestedClient({
          cwd,
          agentDefinitions: Object.values(bundledAgents),
          repositoryIntelligence: false,
          env: {
            PATH: environment.PATH,
            CARGO_NET_OFFLINE: 'true',
            CARGO_HOME: environment.CARGO_HOME,
          },
          inheritEnv: false,
          knowledgeFiles: {},
          userKnowledgeFiles: {},
          harnessStateDir: path.join(temp, 'harness'),
          logger: silentLogger,
          runTimeoutMs: 30_000,
          handleEvent(event) {
            events.push(event)
          },
          spawnSource(executable, argv, options) {
            if (path.basename(executable) === 'semgrep')
              throw Object.assign(new Error('Outside compiler fixture'), {
                code: 'ENOENT',
              })
            if (argv?.some((arg) => arg.includes('cargo ')))
              launches.push({
                command: argv.join(' '),
                cwd: options?.cwd?.toString(),
              })
            return spawn(executable, [...(argv ?? [])], options ?? {})
          },
          hostConfiguration: {
            environment,
            platform: process.platform,
            invocationCwd: cwd,
            projectRoot: cwd,
            home: { kind: 'none' },
            globals: { kind: 'disabled' },
            selection: { kind: 'explicit', path: config, required: true },
            trust: { ancestorConfig: false, projectReadableRoots: false },
          },
        }).run({ agent: 'base2', prompt, signal: abort.signal })
        const tools = events.filter(
          (event): event is PrintModeToolResult => event.type === 'tool_result',
        )
        const hooks = tools.filter(
          (event) => event.toolName === 'run_file_change_hooks',
        )
        const rows = hooks.map((event) =>
          value(event).flatMap((part) =>
            Array.isArray(part)
              ? part.filter(
                  (row): row is Record<string, any> =>
                    Boolean(row) &&
                    typeof row === 'object' &&
                    !Array.isArray(row),
                )
              : [],
          ),
        ) as Record<string, any>[][]
        const summary = JSON.stringify({
          errors,
          requests: [...requests],
          hooks: rows.map((batch) =>
            batch.map((row) => ({
              hookName: row.hookName,
              status: row.executionStatus,
              error: row.errorMessage,
            })),
          ),
          spawns: tools
            .filter((event) =>
              ['spawn_agents', 'spawn_agent_inline'].includes(event.toolName),
            )
            .map((event) =>
              value(event).map((part) => JSON.stringify(part).slice(0, 1_000)),
            ),
          output: result.output,
          active: result.sessionState?.mainAgentState.base2ActiveWork,
          mutations: tools
            .filter((event) => event.toolName === 'edit_transaction')
            .map((event) =>
              value(event).map((part) => JSON.stringify(part).slice(0, 1_000)),
            ),
          errorsObserved: events.filter((event) => event.type === 'error'),
        })
        expect(errors, summary).toEqual([])
        expect(hooks, summary).toHaveLength(scenario === 'repair' ? 2 : 1)
        expect(rows[0]).toHaveLength(3)
        const failure = rows[0]!.find((row) => row.command === clippy)
        expect(failure, summary).toMatchObject({
          validationRoot: root,
          exitCode: 101,
          diagnostics: [
            {
              file: source,
              code: 'E0308',
              pathProvenance: { basis: 'host-cargo-json' },
            },
          ],
        })
        expect(failure!.stdout).toEndWith('…[truncated]')
        const repairs = events.filter(
          (event): event is PrintModeSubagentStart =>
            event.type === 'subagent_start' &&
            event.agentType === 'repair-editor',
        )
        expect(repairs, summary).toHaveLength(1)
        const repairFinish = events.find(
          (event) =>
            event.type === 'subagent_finish' &&
            event.agentId === repairs[0]!.agentId,
        )
        expect(repairFinish, summary).toMatchObject({
          runOutcome: { termination: 'completed' },
        })
        expect(
          repairFinish && 'error' in repairFinish
            ? repairFinish.error
            : undefined,
        ).toBeUndefined()
        expect(repairs[0]!.params).toMatchObject({
          handoff: {
            permissions: { writablePaths: [source] },
            findings: [
              {
                id: findingId,
                files: [source],
                diagnostic: {
                  code: 'E0308',
                  validationRoot: root,
                  validationRootIdentity: failure!.validationRootIdentity,
                  pathProvenance: { basis: 'host-cargo-json' },
                  sourceVersion: expect.stringMatching(
                    /^sha256:[a-f0-9]{64}:\d+$/,
                  ),
                },
              },
            ],
          },
        })
        const commands = [
          'cargo fmt --check',
          clippy,
          'cargo test --workspace --all-targets --message-format=json',
        ]
        for (const batch of rows)
          expect(batch.map((row) => row.command).sort()).toEqual(
            [...commands].sort(),
          )
        for (const command of [
          ...commands,
          'cargo metadata --no-deps --offline --format-version 1',
        ]) {
          expect(
            launches.filter((launch) => launch.command.includes(command)),
            summary,
          ).toHaveLength(scenario === 'repair' ? 2 : 1)
        }
        expect(
          launches.every((launch) => launch.cwd === path.join(cwd, root)),
        ).toBe(true)
        // Runtime compiler output does not acquire the compile-only origin basis.
        const runtimeFailure = rows[0]!.find(
          (row) => row.command === commands[2],
        )!
        expect(runtimeFailure.diagnostics[0].pathProvenance).toBeUndefined()
        expect(readFileSync(path.join(cwd, rootSource), 'utf8')).toBe(
          repositoryBytes,
        )
        expect(readFileSync(path.join(cwd, root, 'Cargo.toml'), 'utf8')).toBe(
          manifest,
        )
        expect(
          readFileSync(path.join(cwd, root, 'tests/protected.rs'), 'utf8'),
        ).toBe(protectedBytes)
        const main = result.sessionState?.mainAgentState
        if (scenario === 'repair') {
          expect(readFileSync(path.join(cwd, source), 'utf8')).toBe(fixed)
          expect(
            rows[1]!.every(
              (row) =>
                row.executionStatus.kind === 'exited' && row.exitCode === 0,
            ),
            summary,
          ).toBe(true)
          expect(main?.base2GateVerification, summary).toMatchObject({
            validation: 'passed',
            review: 'passed',
            workRemaining: false,
          })
          expect(
            main?.base2ActiveWork?.unresolvedValidationFindings ?? [],
          ).toEqual([])
          const runtime = rows[1]!.find((row) => row.command === commands[2])!
          expect(runtime.stdout).toContain('test protected_contract ... ok')
          expect(runtime.stdout).toContain('1 passed; 0 failed')
          expect(main?.base2ActiveWork?.reviewReceipts).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                reviewer: 'code-reviewer',
                verdict: 'LOOKS_GOOD',
                readEvidence: 'native-v1',
              }),
            ]),
          )
        } else {
          expect(readFileSync(path.join(cwd, source), 'utf8')).toBe(broken)
          expect(requests.has('code-reviewer')).toBe(false)
          if (scenario === 'source-cited-noop') {
            expect(issuedNoop).toBe(true)
            expect(requests.get('repair-editor')).toBe(2)
            expect(
              events.some(
                (event) =>
                  event.type === 'text' &&
                  event.agentId === repairs[0]!.agentId &&
                  event.text.includes('<editor_noop>'),
              ),
            ).toBe(true)
          } else {
            expect(offeredRootWrite).toBe(true)
            expect(observedDenialNotices.length).toBeGreaterThan(0)
            const denials = events.filter(
              (event) =>
                event.type === 'error' &&
                event.message.includes(
                  'No edits applied. edits[0].path is outside the admitted write scope',
                ),
            )
            expect(denials).toEqual([
              expect.objectContaining({
                agentId: repairs[0]!.agentId,
                message: expect.stringContaining(
                  'No edits applied. edits[0].path is outside the admitted write scope',
                ),
              }),
            ])
            expect(
              events.some(
                (event) =>
                  event.type === 'tool_call' &&
                  event.agentId === repairs[0]!.agentId &&
                  event.toolName === 'edit_transaction',
              ),
            ).toBe(false)
          }
          expect(main?.base2GateVerification?.validation).not.toBe('passed')
          expect(main?.base2ActiveWork?.currentPhase).toBe('blocked')
          const restored = JSON.parse(JSON.stringify(main?.base2ActiveWork))
          expect(restored.unresolvedValidationFindings).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                id: findingId,
                file: source,
                code: 'E0308',
                disposition: 'no-confirmed-mutation',
              }),
            ]),
          )
        }
        expect(result.runOutcome?.termination, summary).toBe('completed')
        expect(git('diff', '--name-only').trim()).toBe(source)
      } finally {
        globalThis.fetch = originalFetch
        server.stop()
        rmSync(temp, { recursive: true, force: true })
      }
    },
    50_000,
  )
}
