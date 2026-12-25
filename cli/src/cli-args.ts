import { Argument, Command, InvalidArgumentError, Option } from 'commander'
import { VERIFICATION_TARGET_LIST } from '@codebuff/common/util/verification-targets'
import type { VerifyDiscoverArgs } from './commands/verify-discover-command'
import type {
  VerifyCheckArgs,
  VerifyCompareArgs,
  VerifyInspectArgs,
  VerifyInvestigateArgs,
} from './commands/verify-command'
import { parseExtArgs } from './commands/ext-command-args'
import { parseProviderCommandArgs } from './commands/provider-command-args'
import { parseWorkspaceServiceCommandArgs, type WorkspaceServiceCommandArgs } from './commands/workspace-service-args'
import { COMMAND_APPROVAL_MODES } from './utils/command-approvals'
import { AGENT_MODE_TO_ID } from './utils/constants'
import { isHeadlessSessionId } from './utils/headless-sessions'

import type { ExtCommandArgs } from './commands/ext-command-args'
import type { ProviderCommandArgs } from './commands/provider-command-args'
import type { AgentMode } from './utils/constants'
import type { HarnessApprovalMode } from '@openbuff/sdk'

export type ParsedArgs = {
  initialPrompt: string | null
  agent?: string
  clearLogs: boolean
  continue: boolean
  continueId?: string | null
  cwd?: string
  initialMode?: AgentMode
  trustProjectAgents: boolean
  approvalMode?: HarnessApprovalMode
  tmuxPlaybackExecutable?: string
  init?: { cwd?: string }
  /** `openbuff ext …`: manage skills and MCP servers (non-renderer). */
  ext?: { args: ExtCommandArgs; global: boolean }
  provider?: ProviderCommandArgs
  jobs?: { socketPath: string; token?: string; cwd?: string; json: boolean }
  service?: WorkspaceServiceCommandArgs
  /**
   * Populated ONLY when the `serve` subcommand ran (undefined otherwise).
   * `trustProjectAgents` mirrors the serve-level `--trust-project-agents`
   * flag (default false); cli/src/index.tsx resolves the effective serve
   * trust (flag OR trusted-roots allowlist) from it (NEW-2, design §12.8).
   */
  serve?:
    | { transport: 'stdio'; agentId?: string; trustProjectAgents: boolean }
    | {
        transport: 'socket'
        socketPath: string
        token?: string
        allowWorkspaceJobs?: boolean
        agentId?: string
        trustProjectAgents: boolean
      }
  /**
   * Populated ONLY when the `mcp` subcommand ran (undefined otherwise).
   * P1-T4: an MCP server over stdio exposing the SDK's read-only in-process
   * surfaces. `--mutations` arms the opt-in receipt-backed edit tooling
   * (`apply_edits`); the server stays read-only unless it is passed.
   */
  mcp?: { mutations?: boolean }
  /**
   * Populated ONLY when the `run` subcommand ran (undefined otherwise).
   * P1-T5: headless/CI mode — run the agent non-interactively on a prompt.
   * `json` selects the machine-readable ndjson event stream on stdout
   * (otherwise only `text` events stream); `agentId` overrides the default
   * 'base2' agent; `timeout` is the explicit `--timeout <seconds>` deadline
   * (undefined = no timeout, the previous behavior). The process exit code
   * reflects the run outcome.
   */
  run?: {
    prompt: string
    readFromStdin?: boolean
    json: boolean
    agentId?: string
    model?: string
    outputSchema?: string
    requireGate?: boolean
    continue?: boolean
    continueId?: string
    timeout?: number
  }
  /**
   * Populated ONLY when the `replay` subcommand ran (undefined otherwise).
   * P2-T3: deterministic replay/fork of a P2-T2 run journal. `runId` names
   * the run to replay (required positional); `fromStep` replays from a step
   * boundary; `model` overrides the replayed run's model; `json` selects the
   * machine-readable ndjson event stream on stdout (otherwise a
   * human-readable replay trace). The process exit code reflects the replay
   * outcome.
   */
  replay?: {
    runId: string
    fromStep?: number
    toStep?: number
    event?: string
    find?: string
    model?: string
    json: boolean
  }
  /** Operator-selected check; there is no provider or renderer on this path. */
  verifyDiscover?: VerifyDiscoverArgs
  verifyInspect?: VerifyInspectArgs
  verifyCheck?: VerifyCheckArgs
  verifyCompare?: VerifyCompareArgs
  verifyInvestigate?: VerifyInvestigateArgs
  reviewRuntime?: { cwd?: string; command: string; timeoutSeconds: number; expectedSnapshotId?: string }
  /**
   * Populated ONLY when the `dash` subcommand ran (undefined otherwise).
   * P2-T7: localhost+token HTTP dashboard over the run journals, receipts,
   * and gate timelines. Exactly ONE mode is active: `exportDir` selects the
   * static HTML export (no server); otherwise the dashboard serves.
   * `port` is the explicit `--port` value only (undefined = 0 = random free
   * port); `token` is the explicit `--token` value only (undefined = the
   * OPENBUFF_DASH_TOKEN env fallback, else a generated token printed to
   * stderr — never stdout, which may be piped); `open` mirrors `--no-open`
   * (true by default: the URL is printed; no browser is auto-opened in this
   * slice).
   */
  dash?: { port?: number; token?: string; exportDir?: string; open: boolean }
  /**
   * P1-T3 TUI attach mode. Populated ONLY when `--attach` (optionally with
   * `--serve-socket`/`--serve-token`) is passed; `undefined` keeps the
   * default in-process backend. When set, the CLI's client runs prompts
   * against a live `openbuff serve` over ACP instead of in-process, and
   * supports detach/reattach to the live session. `socketPath`/`token` carry
   * the explicit flag values only; when omitted, cli/src/index.tsx falls back
   * to OPENBUFF_SERVE_SOCKET/OPENBUFF_SERVE_TOKEN (parse-time completeness is
   * validated against the injected `options.env`).
   */
  attach?: { socketPath?: string; token?: string }
}

/**
 * True when the parsed argv dispatches to the interactive OpenTUI renderer
 * rather than a non-renderer command path. The serve/mcp/run/replay commands
 * use stdin/stdout as the ACP/MCP/ndjson protocol wire and return from main()
 * before a renderer is created, so anything that would read stdin or write to
 * the TTY (e.g. the deferred OSC theme probe) must be suppressed on those
 * paths to preserve protocol-wire exclusivity of stdin/stdout.
 */
export function isRendererCommand(args: ParsedArgs): boolean {
  return (
    !args.init &&
    !args.provider &&
    !args.serve &&
    !args.jobs &&
    !args.service &&
    !args.mcp &&
    !args.ext &&
    !args.run &&
    !args.reviewRuntime &&
    !args.verifyDiscover &&
    !args.verifyInspect &&
    !args.verifyCheck &&
    !args.verifyCompare &&
    !args.verifyInvestigate &&
    !args.replay &&
    !args.dash
  )
}

export function getCliUserArgs(argv: string[]): string[] {
  const rawUserArgs = argv.slice(2)
  const approvalPrefixLength =
    rawUserArgs[0] === '--approval-mode'
      ? 2
      : rawUserArgs[0]?.startsWith('--approval-mode=')
        ? 1
        : 0
  const subcommand = rawUserArgs[approvalPrefixLength]
  return approvalPrefixLength && ['run', 'serve'].includes(subcommand)
    ? [
        subcommand,
        ...rawUserArgs.slice(0, approvalPrefixLength),
        ...rawUserArgs.slice(approvalPrefixLength + 1),
      ]
    : rawUserArgs
}

/** Early diagnostic routing must agree with the parser before SDK imports run. */
export function isNonRendererCommandArgv(argv: string[]): boolean {
  return ['init', 'provider', 'run', 'review-runtime', 'verify', 'serve', 'mcp', 'ext', 'replay', 'dash', 'jobs', 'service', 'workspace-session'].includes(
    getCliUserArgs(argv)[0],
  )
}

export function parseCliArgs(
  argv: string[],
  options: {
    version: string
    exitOverride?: boolean
    /**
     * Env fallback source for the `--attach` socket (OPENBUFF_SERVE_SOCKET).
     * The parser reads no ambient process.env — cli/src/index.tsx injects
     * getCliEnv() here so the documented "pass --serve-socket <path> or set
     * OPENBUFF_SERVE_SOCKET" contract can be validated up front. Only the
     * socket is checked (the token is optional); the fallback VALUES are
     * applied by cli/src/index.tsx where the attach target is recorded.
     */
    env?: { OPENBUFF_SERVE_SOCKET?: string }
  },
): ParsedArgs {
  // The tests (and cli/src/index.tsx) pass a full argv with the node+script
  // prefix, i.e. ['node', 'openbuff', ...userArgs]. Detect an explicit leading
  // subcommand token (`serve`, `mcp`) in the user args BEFORE constructing the
  // top-level program.
  // Registering `.command('serve')` on the same program that parses prompts
  // makes commander treat the first positional prompt as an unknown command,
  // so the two paths are kept fully separate.
  const userArgs = getCliUserArgs(argv)
  const approvalOption = () =>
    new Option(
      '--approval-mode <mode>',
      'Command approvals: balanced (routine commands run freely), strict, or allow-all (no prompts)',
    ).choices([...COMMAND_APPROVAL_MODES])

  if (userArgs[0] === 'provider') {
    return {
      initialPrompt: null,
      clearLogs: false,
      continue: false,
      continueId: null,
      trustProjectAgents: false,
      provider: parseProviderCommandArgs(userArgs.slice(1), options.exitOverride),
    }
  }

  if (userArgs[0] === 'init') {
    const initProgram = new Command()
      .name('openbuff init')
      .description(
        'Create starter project knowledge and agent types locally, without a provider',
      )
      .option(
        '--cwd <directory>',
        'Existing project directory (default: current directory)',
      )
      .allowExcessArguments(false)
    if (options.exitOverride) initProgram.exitOverride()
    initProgram.parse([argv[0], argv[1], ...userArgs.slice(1)])
    const cwd = initProgram.opts().cwd as string | undefined
    return {
      initialPrompt: null,
      clearLogs: false,
      continue: false,
      continueId: null,
      trustProjectAgents: false,
      init: cwd === undefined ? {} : { cwd },
    }
  }

  if (userArgs[0] === 'service') {
    return { initialPrompt: null, clearLogs: false, continue: false, continueId: null, trustProjectAgents: false,
      service: parseWorkspaceServiceCommandArgs(userArgs.slice(1), options.exitOverride) }
  }

  if (userArgs[0] === 'jobs') {
    const command = new Command().name('openbuff jobs')
      .description('Read a workspace Jobs snapshot from an opted-in local serve socket')
      .option('--serve-socket <path>', 'Unix socket of the owning host (or OPENBUFF_SERVE_SOCKET)')
      .option('--serve-token <token>', 'Socket token (or OPENBUFF_SERVE_TOKEN)')
      .option('--cwd <directory>', 'Exact worktree to inspect (default: current directory)')
      .option('--json', 'Print the typed Jobs snapshot as JSON')
      .allowExcessArguments(false)
    if (options.exitOverride) command.exitOverride()
    command.parse([argv[0], argv[1], ...userArgs.slice(1)])
    const opts = command.opts<{ serveSocket?: string; serveToken?: string; cwd?: string; json?: boolean }>()
    const socketPath = opts.serveSocket ?? options.env?.OPENBUFF_SERVE_SOCKET
    if (typeof socketPath !== 'string' || !socketPath.trim()) {
      const message = 'jobs requires --serve-socket or OPENBUFF_SERVE_SOCKET'
      command.error(message)
      throw new Error(message)
    }
    if (opts.serveToken !== undefined && !opts.serveToken.trim()) command.error('--serve-token must not be empty')
    return {
      initialPrompt: null, clearLogs: false, continue: false, continueId: null, trustProjectAgents: false,
      jobs: { socketPath, json: opts.json === true, ...(opts.serveToken && { token: opts.serveToken }), ...(opts.cwd && { cwd: opts.cwd }) },
    }
  }

  if (userArgs[0] === 'serve') {
    // `openbuff serve` subcommand (P1-T2 Wave-2). This wave only PARSES it
    // into ParsedArgs.serve; wiring it into cli/src/index.tsx is a FOLLOW-UP
    // wave.
    const serveProgram = new Command()
    serveProgram
      .name('openbuff serve')
      .addOption(approvalOption())
      .description(
        'Run the ACP bridge over stdio (default) or a unix domain socket',
      )
      .option('--stdio', 'Serve the ACP bridge over stdio (default)')
      .option(
        '--socket <path>',
        'Serve the ACP bridge over a unix domain socket at the given path',
      )
      .option(
        '--socket-token <token>',
        'Token clients must present on --socket (generated by the CLI if omitted)',
      )
      .option('--workspace-jobs', 'Allow authenticated socket owners to inspect and stop jobs in their worktree')
      .option(
        '--agent <id>',
        `Run a specific agent id for served prompt turns (default: ${AGENT_MODE_TO_ID.DEFAULT})`,
      )
      .option(
        '--trust-project-agents',
        'Trust this project: load its agents, skills, MCP config and openbuff.json providers/hooks/approvalMode (recorded as a persistent grant)',
      )
      .allowExcessArguments(true)
    if (options.exitOverride) {
      serveProgram.exitOverride()
    }
    // Re-attach the node/script prefix and drop the leading `serve` token so
    // commander parses only the serve-specific options.
    serveProgram.parse([argv[0], argv[1], ...userArgs.slice(1)])
    const serveOpts = serveProgram.opts()
    const serveAgentId =
      typeof serveOpts.agent === 'string' ? serveOpts.agent : undefined
    // Serve-level trust flag (NEW-2): defaults to false when absent.
    const serveTrustProjectAgents = serveOpts.trustProjectAgents === true
    // SEC-4: an explicitly EMPTY --socket-token ("" or whitespace) is an
    // auth bypass — any client satisfies an empty expected token — so it is
    // rejected, never carried. Omitting the flag stays the documented path
    // (the CLI generates a 256-bit CSPRNG token).
    if (
      typeof serveOpts.socketToken === 'string' &&
      serveOpts.socketToken.trim().length === 0
    ) {
      serveProgram.error(
        '--socket-token must not be empty (omit it to generate one)',
      )
    }
    // An explicitly EMPTY --socket ("" or whitespace) must fail closed too:
    // carrying it would select the socket transport with an empty path
    // (no usable bind target). Same empty-value contract as --socket-token
    // above; omitting the flag stays the stdio default.
    if (
      typeof serveOpts.socket === 'string' &&
      serveOpts.socket.trim().length === 0
    ) {
      serveProgram.error('--socket must not be empty (pass a unix socket path)')
    }
    if (serveOpts.workspaceJobs && (serveOpts.stdio || typeof serveOpts.socket !== 'string')) {
      serveProgram.error('--workspace-jobs requires --socket without --stdio')
    }
    const serve: ParsedArgs['serve'] =
      typeof serveOpts.socket === 'string'
        ? {
            transport: 'socket',
            socketPath: serveOpts.socket,
            trustProjectAgents: serveTrustProjectAgents,
            ...(serveOpts.workspaceJobs === true ? { allowWorkspaceJobs: true } : {}),
            ...(typeof serveOpts.socketToken === 'string'
              ? { token: serveOpts.socketToken }
              : {}),
            ...(serveAgentId ? { agentId: serveAgentId } : {}),
          }
        : {
            transport: 'stdio',
            trustProjectAgents: serveTrustProjectAgents,
            ...(serveAgentId ? { agentId: serveAgentId } : {}),
          }
    return {
      initialPrompt: null,
      clearLogs: false,
      continue: false,
      continueId: null,
      trustProjectAgents: false,
      ...(serveOpts.approvalMode
        ? { approvalMode: serveOpts.approvalMode }
        : {}),
      serve,
    }
  }

  if (userArgs[0] === 'ext') {
    // Hand-parsed like `mcp`/`serve` so positional prompts keep working.
    const parsed = parseExtArgs(userArgs.slice(1))
    return {
      initialPrompt: null,
      clearLogs: false,
      continue: false,
      continueId: null,
      trustProjectAgents: parsed.trust,
      ext: { args: parsed.args, global: parsed.global },
    }
  }

  if (userArgs[0] === 'mcp') {
    // `openbuff mcp` subcommand (P1-T4). Kept off the top-level program for
    // exactly the reason the comment above names for `serve`: registering
    // `.command('mcp')` there would break positional prompts.
    const mcpProgram = new Command()
    mcpProgram
      .name('openbuff mcp')
      .description('Run the Openbuff MCP server over stdio')
      .option(
        '--mutations',
        'Arm receipt-backed edit tooling (apply_edits) on the MCP server',
      )
      .allowExcessArguments(true)
      // Tolerate unknown options too: an MCP host config may pass flags a
      // future CLI understands; failing hard on them would break the host.
      .allowUnknownOption(true)
    if (options.exitOverride) {
      mcpProgram.exitOverride()
    }
    // Re-attach the node/script prefix and drop the leading `mcp` token so
    // commander parses only the mcp-specific options (currently --mutations).
    mcpProgram.parse([argv[0], argv[1], ...userArgs.slice(1)])
    return {
      initialPrompt: null,
      clearLogs: false,
      continue: false,
      continueId: null,
      trustProjectAgents: false,
      mcp: { mutations: mcpProgram.opts().mutations === true },
    }
  }

  if (userArgs[0] === 'verify') {
    const program = new Command().name('openbuff verify')
      .description('Discover verification targets or inspect recorded verification evidence without executing project commands')
      .allowExcessArguments(false)
    if (options.exitOverride) program.exitOverride()
    let verifyDiscover: VerifyDiscoverArgs | undefined
    let verifyInspect: VerifyInspectArgs | undefined
    let verifyCheck: VerifyCheckArgs | undefined
    let verifyCompare: VerifyCompareArgs | undefined
    let verifyInvestigate: VerifyInvestigateArgs | undefined
    program.command('discover')
      .description('Inspect a target’s registered owner and toolchain requirements')
      .argument('<relative-path>')
      .addOption(new Option('--operation <operation>', 'Registered target operation')
        .choices([...new Set(VERIFICATION_TARGET_LIST.flatMap(target => target.operations))].sort()).makeOptionMandatory())
      .option('--cwd <root>', 'Project root (default: current directory)')
      .option('--json', 'Print one structured discovery result')
      .allowExcessArguments(false)
      .action((targetPath: string, opts: { operation: VerifyDiscoverArgs['operation']; cwd?: string; json?: boolean }) => {
        if (opts.cwd !== undefined && (!opts.cwd.trim() || opts.cwd.includes('\0'))) program.error('--cwd requires a non-empty project root.')
        verifyDiscover = { targetPath, operation: opts.operation, cwd: opts.cwd, json: opts.json === true }
      })
    program.command('inspect')
      .description('Read-only inspection of a recorded verification result and redacted evidence links (launches nothing)')
      .argument('<result-id>')
      .requiredOption('--evidence-dir <dir>', 'Directory holding the private verification evidence store')
      .requiredOption('--worktree-scope <scope>', 'Authorized worktree scope for this result')
      .requiredOption('--session-id <id>', 'Authorized session ID for this result')
      .option('--manifest-hash <sha256>', 'Current 64-hex input manifest hash for staleness check')
      .option('--toolchain-version <version>', 'Current toolchain version for staleness check')
      .option('--json', 'Print one structured inspection result')
      .allowExcessArguments(false)
      .action((resultId: string, opts: {
        evidenceDir: string
        worktreeScope: string
        sessionId: string
        manifestHash?: string
        toolchainVersion?: string
        json?: boolean
      }) => {
        if (!resultId.trim() || resultId.includes('\0')) program.error('<result-id> must be non-empty.')
        if (!opts.evidenceDir.trim() || opts.evidenceDir.includes('\0')) program.error('--evidence-dir requires a non-empty directory.')
        if (opts.manifestHash !== undefined && !/^[a-f0-9]{64}$/.test(opts.manifestHash)) {
          program.error('--manifest-hash must be a 64-character lowercase hex SHA-256 digest.')
        }
        verifyInspect = {
          resultId,
          evidenceDir: opts.evidenceDir,
          worktreeScope: opts.worktreeScope,
          sessionId: opts.sessionId,
          currentManifestHash: opts.manifestHash,
          currentToolchainVersion: opts.toolchainVersion,
          json: opts.json === true,
        }
      })
    program.command('check')
      .description('Run a model-free advisory verification check for a registered pilot profile')
      .addArgument(
        new Argument('<profile>', 'Registered model-free check profile').choices([
          'ts-public-api',
          'hdl-vcd',
          'polyglot-order',
          'polyglot-abi',
        ]),
      )
      .option('--cwd <root>', 'Project or fixture root (default: current directory)')
      .option('--baseline <path>', 'Baseline file path (TS entry/.d.ts or VCD)')
      .option('--candidate <path>', 'Candidate file path (TS entry/.d.ts or VCD)')
      .option('--package-name <name>', 'Package name for ts-public-api profile')
      .option('--evidence-dir <dir>', 'Optional private directory to persist the SQLite evidence record')
      .option('--worktree-scope <scope>', 'Worktree scope when persisting evidence')
      .option('--session-id <id>', 'Session ID when persisting evidence')
      .option('--json', 'Print one structured verification check result')
      .allowExcessArguments(false)
      .action((profile: VerifyCheckArgs['profile'], opts: {
        cwd?: string
        baseline?: string
        candidate?: string
        packageName?: string
        evidenceDir?: string
        worktreeScope?: string
        sessionId?: string
        json?: boolean
      }) => {
        verifyCheck = {
          profile,
          projectRoot: opts.cwd,
          baselinePath: opts.baseline,
          candidatePath: opts.candidate,
          packageName: opts.packageName,
          evidenceDir: opts.evidenceDir,
          worktreeScope: opts.worktreeScope,
          sessionId: opts.sessionId,
          json: opts.json === true,
        }
      })
    program.command('compare')
      .description('Read-only comparison of two recorded verification results (launches nothing)')
      .argument('<baseline-result-id>')
      .argument('<candidate-result-id>')
      .requiredOption('--evidence-dir <dir>', 'Directory holding the private verification evidence store')
      .requiredOption('--worktree-scope <scope>', 'Authorized worktree scope for both results')
      .requiredOption('--session-id <id>', 'Authorized session ID for both results')
      .option('--json', 'Print one structured comparison result')
      .allowExcessArguments(false)
      .action((baselineResultId: string, candidateResultId: string, opts: {
        evidenceDir: string
        worktreeScope: string
        sessionId: string
        json?: boolean
      }) => {
        verifyCompare = {
          baselineResultId,
          candidateResultId,
          evidenceDir: opts.evidenceDir,
          worktreeScope: opts.worktreeScope,
          sessionId: opts.sessionId,
          json: opts.json === true,
        }
      })
    program.command('investigate')
      .description('Run a deterministic model-free bounded investigation from a JSON spec')
      .argument('<spec-path>')
      .option('--evidence-dir <dir>', 'Optional private evidence directory')
      .option('--worktree-scope <scope>', 'Optional worktree scope')
      .option('--session-id <id>', 'Optional session ID')
      .option('--json', 'Print one structured investigation result')
      .allowExcessArguments(false)
      .action((specPath: string, opts: {
        evidenceDir?: string
        worktreeScope?: string
        sessionId?: string
        json?: boolean
      }) => {
        verifyInvestigate = {
          specPath,
          evidenceDir: opts.evidenceDir,
          worktreeScope: opts.worktreeScope,
          sessionId: opts.sessionId,
          json: opts.json === true,
        }
      })
    program.parse([argv[0], argv[1], ...userArgs.slice(1)])
    if (verifyDiscover) {
      return { initialPrompt: null, clearLogs: false, continue: false, continueId: null, trustProjectAgents: false, verifyDiscover }
    }
    if (verifyInspect) {
      return { initialPrompt: null, clearLogs: false, continue: false, continueId: null, trustProjectAgents: false, verifyInspect }
    }
    if (verifyCheck) {
      return { initialPrompt: null, clearLogs: false, continue: false, continueId: null, trustProjectAgents: false, verifyCheck }
    }
    if (verifyCompare) {
      return { initialPrompt: null, clearLogs: false, continue: false, continueId: null, trustProjectAgents: false, verifyCompare }
    }
    if (verifyInvestigate) {
      return { initialPrompt: null, clearLogs: false, continue: false, continueId: null, trustProjectAgents: false, verifyInvestigate }
    }
    program.error('Expected `verify discover`, `verify inspect`, `verify check`, `verify compare`, or `verify investigate`.')
  }

  if (userArgs[0] === 'review-runtime') {
    const command = new Command()
      .name('openbuff review-runtime')
      .description('Run one operator-selected check in a trusted Git worktree and emit a JSON receipt. Runs project code as you, not in a sandbox by default; never clears the review gate.')
      .requiredOption('--command <shell-command>', 'Exact local test, smoke check, or benchmark to run')
      .option('--cwd <directory>', 'Working directory (default: current directory)')
      .option('--timeout <seconds>', 'Overall deadline in seconds, 1–900', '120')
      .option('--snapshot <id>', 'Require the bare worktree snapshot ID before running (not a v3 gate token)')
      .allowExcessArguments(false)
    if (options.exitOverride) command.exitOverride()
    command.parse([argv[0], argv[1], ...userArgs.slice(1)])
    const opts = command.opts<{ command: string; cwd?: string; timeout: string; snapshot?: string }>()
    const timeoutSeconds = Number(opts.timeout)
    if (!/^\d+$/.test(opts.timeout) || timeoutSeconds < 1 || timeoutSeconds > 900)
      command.error('--timeout must be an integer from 1 to 900 seconds.')
    if (!opts.command.trim() || opts.command.length > 4000 || opts.command.includes('\0'))
      command.error('--command must contain 1–4000 characters of shell command text.')
    if (opts.snapshot !== undefined && !/^[a-f0-9]{64}$/.test(opts.snapshot))
      command.error('--snapshot must be a 64-character lowercase hex worktree ID, not a v3 gate token.')
    return {
      initialPrompt: null, clearLogs: false, continue: false, continueId: null, trustProjectAgents: false,
      reviewRuntime: { command: opts.command, cwd: opts.cwd, timeoutSeconds, expectedSnapshotId: opts.snapshot },
    }
  }

  if (userArgs[0] === 'run') {
    // `openbuff run` subcommand (P1-T5): headless/CI mode. Kept off the
    // top-level program for exactly the reason the comment above names for
    // `serve`: registering `.command('run')` there would break positional
    // prompts. stdout carries ONLY the machine-readable stream in --json mode.
    const runProgram = new Command()
    runProgram
      .name('openbuff run')
      .addOption(approvalOption())
      .description(
        'Run an agent non-interactively on a prompt and exit (headless/CI mode)',
      )
      .option(
        '--json',
        'Emit machine-readable events (one JSON object per line) on stdout',
      )
      .option(
        '--agent <id>',
        `Run a specific agent id (default: ${AGENT_MODE_TO_ID.DEFAULT})`,
      )
      .option(
        '--trust-project-agents',
        'Trust this project (agents, skills, MCP config and openbuff.json); recorded as an explicit grant',
      )
      .option(
        '--output-schema <file>',
        'Require a bounded JSON object output schema; print validated JSON or a final --json result event',
      )
      .option(
        '--require-gate',
        'Exit non-zero without fresh configured validation and independent Base2 review of the resulting source',
      )
      .option(
        '--model <id>',
        'Primary provider/model for this run and its descendants; does not change configuration',
      )
      .option(
        '--timeout <seconds>',
        'Abort the run after this many seconds (default: no timeout)',
      )
      .option(
        '-p, --prompt <text>',
        'Prompt text (otherwise use positional text or piped UTF-8 stdin)',
      )
      .option(
        '--continue [id]',
        'Continue the last saved headless conversation or an explicit session ID; supply a new prompt with -p or stdin',
      )
      .argument(
        '[prompt...]',
        'Prompt to send; omitted or a lone - reads stdin',
      )
      .allowExcessArguments(true)
    if (options.exitOverride) {
      runProgram.exitOverride()
    }
    // Prompt admission is deferred only for the explicit stdin case; the
    // command refuses TTY/empty/oversized input before creating a client.
    runProgram.parse([argv[0], argv[1], ...userArgs.slice(1)])
    const runOpts = runProgram.opts()
    const continueId =
      typeof runOpts.continue === 'string' ? runOpts.continue : undefined
    if (continueId !== undefined && !isHeadlessSessionId(continueId))
      runProgram.error(
        '--continue requires a safe session ID (1–128 letters, digits, dots, underscores or hyphens), not a path.',
      )
    if (runOpts.prompt !== undefined && runProgram.args.length)
      runProgram.error(
        'Provide either --prompt/-p or positional prompt text, not both.',
      )
    const readFromStdin =
      runOpts.prompt === undefined &&
      (runProgram.args.length === 0 ||
        (runProgram.args.length === 1 && runProgram.args[0] === '-'))
    const prompt = readFromStdin
      ? ''
      : (runOpts.prompt ?? runProgram.args.join(' '))
    if (!readFromStdin && !prompt.trim())
      runProgram.error('The explicit prompt must not be empty.')
    const outputSchema = runOpts.outputSchema as string | undefined
    if (
      outputSchema !== undefined &&
      (!outputSchema.trim() || outputSchema.includes('\0'))
    )
      runProgram.error('--output-schema must be a non-empty file path.')
    const runModel = runOpts.model as string | undefined
    if (
      runModel !== undefined &&
      (!runModel ||
        runModel.length > 1024 ||
        /[\s\x00-\x1f\x7f]/.test(runModel))
    )
      runProgram.error(
        '--model must be a non-empty provider/model identifier without whitespace or control characters.',
      )
    const runAgentId =
      typeof runOpts.agent === 'string' ? runOpts.agent : undefined
    // Fail-closed --timeout validation, mirroring the --from-step contract:
    // commander passes the raw string through, so a strict DECIMAL integer
    // check runs first ('' / '0x10' / '1e2' must never silently parse), and
    // 0 is rejected because a zero-second deadline would abort immediately.
    let timeoutSeconds: number | undefined
    if (typeof runOpts.timeout === 'string') {
      const rawTimeout = runOpts.timeout.trim()
      if (
        !/^\d+$/.test(rawTimeout) ||
        !Number.isSafeInteger(Number(rawTimeout)) ||
        Number(rawTimeout) < 1 ||
        Number(rawTimeout) > 2147483
      ) {
        runProgram.error(
          `--timeout must be a positive integer in [1, 2147483] seconds, got ${JSON.stringify(runOpts.timeout)}`,
        )
      }
      timeoutSeconds = Number(rawTimeout)
    }
    return {
      initialPrompt: null,
      clearLogs: false,
      continue: false,
      continueId: null,
      trustProjectAgents: runOpts.trustProjectAgents === true,
      ...(runOpts.approvalMode ? { approvalMode: runOpts.approvalMode } : {}),
      run: {
        prompt,
        ...(readFromStdin ? { readFromStdin: true } : {}),
        json: runOpts.json === true,
        ...(runAgentId ? { agentId: runAgentId } : {}),
        ...(runModel !== undefined ? { model: runModel } : {}),
        ...(outputSchema !== undefined ? { outputSchema } : {}),
        ...(runOpts.requireGate === true ? { requireGate: true } : {}),
        ...(runOpts.continue !== undefined ? { continue: true } : {}),
        ...(continueId !== undefined ? { continueId } : {}),
        ...(timeoutSeconds !== undefined ? { timeout: timeoutSeconds } : {}),
      },
    }
  }

  if (userArgs[0] === 'replay') {
    // `openbuff replay` subcommand (P2-T3): deterministic replay/fork of a
    // P2-T2 run journal. Kept off the top-level program for exactly the
    // reason the comment above names for `serve`: registering
    // `.command('replay')` there would break positional prompts. stdout
    // carries ONLY the machine-readable stream in --json mode.
    const replayProgram = new Command()
    replayProgram
      .name('openbuff replay')
      .description(
        'Inspect recorded journal evidence without running inference or tools',
      )
      .argument('<runId>', 'Run id to replay')
      .option('--from-step <n>', 'Replay from a step boundary')
      .option('--to-step <n>', 'Inspect through this recorded step (inclusive)')
      .option(
        '--event <kind>',
        'Filter recorded event kind, for example tool_result',
      )
      .option(
        '--find <text>',
        'Find literal text in retained recorded evidence',
      )
      .option(
        '--model <id>',
        'Annotate recorded replay metadata; does not run inference',
      )
      .option(
        '--json',
        'Emit machine-readable events (one JSON object per line) on stdout',
      )
      .allowExcessArguments(true)
    if (options.exitOverride) {
      replayProgram.exitOverride()
    }
    // Re-attach the node/script prefix and drop the leading `replay` token so
    // commander parses only the replay-specific options. `.argument('<runId>')
    // is required, so a replay with no runId errors via commander's error path
    // (exitOverride in tests, process exit in production) and never runs.
    replayProgram.parse([argv[0], argv[1], ...userArgs.slice(1)])
    const replayOpts = replayProgram.opts()
    const runId = replayProgram.args[0]
    // Validate --from-step: commander passes the raw string through, so the
    // documented fail-closed contract requires a strict DECIMAL integer.
    // Plain `Number()` parsing is too lax: '' / '   ' parse to 0 (silently
    // replaying from step 0) and '0x10' / '1e2' parse as integers, so an
    // explicit decimal-digit check runs first and any other shape errors.
    let fromStep: number | undefined
    if (typeof replayOpts.fromStep === 'string') {
      const rawFromStep = replayOpts.fromStep.trim()
      if (
        !/^\d+$/.test(rawFromStep) ||
        !Number.isSafeInteger(Number(rawFromStep))
      ) {
        replayProgram.error(
          `--from-step must be a non-negative integer in [0, ${Number.MAX_SAFE_INTEGER}], got ${JSON.stringify(replayOpts.fromStep)}`,
        )
      }
      fromStep = Number(rawFromStep)
    }
    const replayModel =
      typeof replayOpts.model === 'string' ? replayOpts.model : undefined
    let toStep: number | undefined
    if (typeof replayOpts.toStep === 'string') {
      const raw = replayOpts.toStep.trim()
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
        replayProgram.error(
          `--to-step must be a non-negative integer in [0, ${Number.MAX_SAFE_INTEGER}]`,
        )
      }
      toStep = Number(raw)
      if (toStep < (fromStep ?? 0))
        replayProgram.error('--to-step must be at least --from-step')
    }
    return {
      initialPrompt: null,
      clearLogs: false,
      continue: false,
      continueId: null,
      trustProjectAgents: false,
      replay: {
        runId,
        ...(fromStep !== undefined ? { fromStep } : {}),
        ...(toStep !== undefined ? { toStep } : {}),
        ...(typeof replayOpts.event === 'string'
          ? { event: replayOpts.event }
          : {}),
        ...(typeof replayOpts.find === 'string'
          ? { find: replayOpts.find }
          : {}),
        ...(replayModel ? { model: replayModel } : {}),
        json: replayOpts.json === true,
      },
    }
  }

  if (userArgs[0] === 'dash') {
    // `openbuff dash` subcommand (P2-T7): localhost+token dashboard over the
    // run journals, receipts, and gate timelines, or a static HTML export
    // with --export. Kept off the top-level program for exactly the reason
    // the comment above names for `serve`: registering `.command('dash')`
    // there would break positional prompts. The dashboard serves on
    // 127.0.0.1 ONLY and prints the tokenless base URL to stdout (stdout may
    // be piped); the token-bearing URL and the generated token go to stderr.
    const dashProgram = new Command()
    dashProgram
      .name('openbuff dash')
      .description(
        'Serve the local run/receipt/gate dashboard on 127.0.0.1 (or export it as static HTML with --export)',
      )
      .option(
        '--port <n>',
        'TCP port to bind on 127.0.0.1 (default: 0 = random free port)',
      )
      .option(
        '--token <t>',
        'Dashboard auth token (generated and printed to stderr when omitted)',
      )
      .option(
        '--export <dir>',
        'Export the dashboard as static HTML + JSON into <dir> instead of serving (mutually exclusive with serving)',
      )
      .option(
        '--no-open',
        'Do not print the dashboard URL on startup (no browser is auto-opened either way)',
      )
      .allowExcessArguments(true)
    if (options.exitOverride) {
      dashProgram.exitOverride()
    }
    // Re-attach the node/script prefix and drop the leading `dash` token so
    // commander parses only the dash-specific options.
    dashProgram.parse([argv[0], argv[1], ...userArgs.slice(1)])
    const dashOpts = dashProgram.opts()
    // Fail-closed --port validation, mirroring the --from-step contract:
    // commander passes the raw string through, so a strict DECIMAL integer
    // check runs first ('' / '0x10' / '1e2' must never silently parse).
    let port: number | undefined
    if (typeof dashOpts.port === 'string') {
      const rawPort = dashOpts.port.trim()
      if (!/^\d+$/.test(rawPort)) {
        dashProgram.error(
          `--port must be a non-negative integer, got ${JSON.stringify(dashOpts.port)}`,
        )
      }
      port = Number(rawPort)
      if (port > 65535) {
        dashProgram.error(`--port must be at most 65535, got ${port}`)
      }
    }
    // SEC: an explicitly EMPTY --token ("" or whitespace) is an auth bypass
    // — any client satisfies an empty expected token — so it is rejected,
    // never carried. Omitting the flag stays the documented path (the CLI
    // honors OPENBUFF_DASH_TOKEN, else generates a 256-bit CSPRNG token and
    // prints it to stderr).
    if (
      typeof dashOpts.token === 'string' &&
      dashOpts.token.trim().length === 0
    ) {
      dashProgram.error('--token must not be empty (omit it to generate one)')
    }
    // An explicitly EMPTY --export ("" or whitespace) must fail closed too:
    // silently dropping it below would degrade the invocation to SERVE mode,
    // so a user asking for a static export would get a token-generating
    // server instead of files. Same empty-value danger contract as --token.
    if (
      typeof dashOpts.export === 'string' &&
      dashOpts.export.trim().length === 0
    ) {
      dashProgram.error('--export must not be empty (pass a directory path)')
    }
    const dashTokenArg =
      typeof dashOpts.token === 'string' && dashOpts.token.length > 0
        ? dashOpts.token
        : undefined
    const dashExportDir =
      typeof dashOpts.export === 'string' && dashOpts.export.length > 0
        ? dashOpts.export
        : undefined
    return {
      initialPrompt: null,
      clearLogs: false,
      continue: false,
      continueId: null,
      trustProjectAgents: false,
      dash: {
        ...(port !== undefined ? { port } : {}),
        ...(dashTokenArg ? { token: dashTokenArg } : {}),
        ...(dashExportDir ? { exportDir: dashExportDir } : {}),
        open: dashOpts.open !== false,
      },
    }
  }

  const program = new Command()
  program
    .name('openbuff')
    .addOption(approvalOption())
    .description('Local/BYOK AI coding assistant')
    .version(options.version, '-v, --version', 'Print the CLI version')
    .option(
      '--agent <agent-id>',
      'Run a specific agent id (skips loading local .agents overrides)',
    )
    .option('--clear-logs', 'Remove any existing CLI log files before starting')
    .option(
      '--continue [conversation-id]',
      'Continue from a previous conversation (optionally specify a conversation id)',
    )
    .option(
      '--cwd <directory>',
      'Set the working directory (default: current directory)',
    )
    .option('--plan', 'Require a compatible local read-only PLAN root (not available with --attach)')
    .option('--tmux-playback-executable <path>',
      'Opt into owned tmux playback in the local Linux TUI (one canonical absolute executable; always asks per playback)',
      (value: string, previous?: string) => {
        if (previous !== undefined) throw new InvalidArgumentError('select exactly one executable')
        return value
      })
    .option('--local', 'Local/BYOK mode (default; kept for compatibility)')
    .option(
      '--trust-project-agents',
      'Trust this project: load its agents, skills, MCP config and openbuff.json providers/hooks/approvalMode (recorded as a persistent grant)',
    )
    .option(
      '--attach',
      'Attach to a running `openbuff serve` over ACP instead of running in-process',
    )
    .option(
      '--serve-socket <path>',
      'Unix socket of a running `openbuff serve` (used with --attach; or OPENBUFF_SERVE_SOCKET)',
    )
    .option(
      '--serve-token <token>',
      'Auth token for --serve-socket (or OPENBUFF_SERVE_TOKEN)',
    )
    .addHelpText(
      'after',
      '\nCommands:\n  init                 Create local project context: openbuff init\n  provider             Manage provider settings: openbuff provider --help\n  run                  Headless agent: openbuff run --timeout 60 "check changes"\n  review-runtime       Run a trusted local check: openbuff review-runtime --help\n  verify               Discover verification targets: openbuff verify discover --help\n  replay               Read recorded evidence: openbuff replay <run-id> --from-step 2\n  dash                 Browse local journals: openbuff dash [--export <directory>]\n  serve                Serve a local agent session: openbuff serve --help\n  jobs                 Inspect jobs on an opted-in local serve socket: openbuff jobs --help\n  workspace-session    Persistent local and SSH workspaces: openbuff workspace-session --help\n  service              Approve and share local worktree services: openbuff service --help\n  mcp                  Serve local tools over MCP: openbuff mcp --help\n\nUse openbuff <command> --help for options.\nWrapper actions: openbuff --check-update checks registry freshness; openbuff --update installs a verified update.\nIn chat: /help opens the slash command directory; /provider configures BYOK routing.',
    )
    .helpOption('-h, --help', 'Show this help message')
    .argument('[prompt...]', 'Initial prompt to send to the agent')
    .allowExcessArguments(true)

  if (options.exitOverride) {
    program.exitOverride()
  }
  program.parse(argv)

  const parsed = program.opts()
  const continueFlag = parsed.continue
  const continueId = typeof continueFlag === 'string' ? continueFlag.trim() || null : null
  // P1-T3: --attach is OFF by default. The parser resolves flags only — the
  // OPENBUFF_SERVE_SOCKET/TOKEN fallback VALUES are applied by
  // cli/src/index.tsx — but the injected `options.env` (never ambient
  // process.env) is consulted here so the documented fallback satisfies the
  // completeness check below instead of hard-erroring before the entry can
  // apply it (the error's own remedy must be reachable).
  const envSocketRaw = options.env?.OPENBUFF_SERVE_SOCKET
  const envSocketPath =
    typeof envSocketRaw === 'string' && envSocketRaw.length > 0
      ? envSocketRaw
      : undefined
  const attachSocketPath =
    typeof parsed.serveSocket === 'string' && parsed.serveSocket.length > 0
      ? parsed.serveSocket
      : undefined
  const attachToken =
    typeof parsed.serveToken === 'string' && parsed.serveToken.length > 0
      ? parsed.serveToken
      : undefined
  const attach =
    parsed.attach === true
      ? {
          ...(attachSocketPath ? { socketPath: attachSocketPath } : {}),
          ...(attachToken ? { token: attachToken } : {}),
        }
      : undefined
  if (parsed.attach === true && !attachSocketPath && !envSocketPath) {
    program.error(
      '--attach requires a serve socket: pass --serve-socket <path> or set OPENBUFF_SERVE_SOCKET',
    )
  }
  if (parsed.attach === true && parsed.approvalMode !== undefined) {
    program.error(
      '--approval-mode is controlled by openbuff serve when using --attach',
    )
  }
  if (parsed.tmuxPlaybackExecutable !== undefined && (attach || parsed.plan === true)) {
    program.error('--tmux-playback-executable is not available with --attach or --plan')
  }
  if (attach && (parsed.plan === true || parsed.agent !== undefined)) {
    program.error('--plan and --agent are controlled by openbuff serve when using --attach; the client cannot verify PLAN authority.')
  }
  if (attach && continueFlag !== undefined && (!continueId || !isHeadlessSessionId(continueId))) {
    program.error('--attach --continue requires the exact client chat ID shown in Workspace.')
  }
  return {
    initialPrompt: program.args.length > 0 ? program.args.join(' ') : null,
    agent: parsed.agent,
    clearLogs: parsed.clearLogs || false,
    continue: Boolean(continueFlag),
    continueId,
    cwd: parsed.cwd,
    initialMode: parsed.plan ? 'PLAN' : undefined,
    trustProjectAgents: parsed.trustProjectAgents === true,
    ...(parsed.approvalMode ? { approvalMode: parsed.approvalMode } : {}),
    ...(parsed.tmuxPlaybackExecutable !== undefined ? { tmuxPlaybackExecutable: parsed.tmuxPlaybackExecutable } : {}),
    serve: undefined,
    mcp: undefined,
    ...(attach ? { attach } : {}),
  }
}
