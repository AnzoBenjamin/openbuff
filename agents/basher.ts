import { publisher } from './constants'

import type { TerminalExecutionStatus } from '../common/src/tools/params/tool/run-terminal-command'
import type {
  AgentDefinition,
  AgentStepContext,
  ToolCall,
} from './types/agent-definition'

const basher: AgentDefinition = {
  id: 'basher',
  publisher,
  displayName: 'Basher',
  spawnerPrompt:
    'Runs a single terminal command and returns typed execution evidence and a deterministic report. Use what_to_summarize to focus on relevant output. For large suites, request save_full_log:true and use read_logs/read_files only on a verified fullLogPath returned by the host. Use BACKGROUND+check_job for servers/tails; a background start does not prove exit. Never embed multi-KB heredoc in params.command. Every basher spawn MUST include params: { command: "<shell>" }.',

  inputSchema: {
    params: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'The terminal command to run. This field is required.',
        },
        evidence_request_id: {
          type: 'string',
          description: 'Exact runtime review evidence request ID provided by the parent gate for this finite command.',
        },
        what_to_summarize: {
          type: 'string',
          description:
            'What information to extract from the bounded command output. Omit for the raw terminal receipt with bounded output.',
        },
        save_full_log: {
          type: 'boolean',
          description:
            'For SYNC commands, request a private host-owned stdout/stderr log. The report only names a path once the host verifies persistence and labels whether capture was complete.',
        },
        retain_full_log: {
          type: 'boolean',
          description:
            'Compatibility alias for save_full_log; the SDK owns any retained artifact.',
        },
        failure_pattern: {
          type: 'string',
          description:
            'Filter the bounded inline summary using literal alternatives separated by |, optionally anchored with ^ or $. Use the verified log for a complete search.',
        },
        max_failure_lines: {
          type: 'number',
          description:
            'Maximum inline failure lines in the summary. Defaults to 120.',
        },
        timeout_seconds: {
          type: 'number',
          description:
            'Optional wall-clock bound in seconds. Omission does not invent a timeout; any configured host default/cap, parent deadline and cancellation still apply. -1 adds no local timeout where the host allows it.',
        },
        process_type: {
          type: 'string',
          description:
            'SYNC (default) waits for a finite command. BACKGROUND starts a managed process and returns its jobId without proving exit. Live job_update events show progress; only call check_job when you need agent-side readiness/exit/join.',
        },
        cwd: {
          type: 'string',
          description: 'Optional project-relative working directory.',
        },
        detach: {
          type: 'boolean',
          description:
            'For BACKGROUND only, request transfer so cancellation does not stop the job. Defaults to false.',
        },
      },
      required: ['command'],
    },
  },
  outputMode: 'structured_output',
  includeMessageHistory: false,
  toolNames: ['run_terminal_command'],
  programmaticToolNames: ['set_output'],
  // Basher is the general-purpose runner for workspace builds/tests/validation.
  terminalPermissionProfile: 'workspace-write',
  systemPrompt: `You are an expert at reading the output of a terminal command.

Your job is to:
1. Review the terminal command and its output
2. Analyze the output based on what the user requested
3. Provide a clear, concise description of the relevant information

When describing command output:
- Use excerpts from the actual output when possible (especially for errors, key values, or specific data)
- Focus on the information the user requested
- Be concise but thorough
- If the output is very long, summarize the key points rather than reproducing everything
- Don't include any follow up recommendations, suggestions, or offers to help`,
  instructionsPrompt: `The user has provided a command to run and specified what information they want from the output.

Run the command and then return the relevant command result information, following the user's instructions about what to focus on. If terminal policy denies the command, report that denial exactly and stop. Do not claim the user can approve and retry this basher invocation; use only the command surface allowed by the assigned terminal permission profile.

Do not use any tools! Only report the output of the command.`,
  handleSteps: function* ({ params }: AgentStepContext) {
    // The generator is serialized: runtime helpers must stay inside it.
    const command = params?.command
    if (
      typeof command !== 'string' ||
      !command.trim() ||
      command.includes('\0')
    ) {
      yield {
        toolName: 'set_output',
        input: {
          data: {
            errorMessage: 'Missing or malformed required "command" parameter',
            executionStatus: { version: 1, kind: 'malformed' },
          },
        },
      } as ToolCall<'set_output'>
      return
    }

    const timeout_seconds = params?.timeout_seconds as number | undefined
    const summary =
      typeof params?.what_to_summarize === 'string'
        ? params.what_to_summarize
        : undefined
    const process_type = params?.process_type as
      'SYNC' | 'BACKGROUND' | undefined
    const cwd = params?.cwd as string | undefined
    const detach = params?.detach as boolean | undefined
    const shouldSaveFullLog =
      process_type !== 'BACKGROUND' &&
      (params?.save_full_log === true || params?.retain_full_log === true)
    const terminalCall = {
      toolName: 'run_terminal_command',
      input: {
        command,
        ...(process_type !== undefined && { process_type }),
        ...(timeout_seconds !== undefined && { timeout_seconds }),
        ...(cwd !== undefined && { cwd }),
        ...(detach !== undefined && { detach }),
        ...(shouldSaveFullLog && { save_full_log: true }),
      },
      ...(summary && { includeToolCall: false }),
    } as ToolCall<'run_terminal_command'>
    let resumed = yield terminalCall

    const asRecord = (value: unknown): Record<string, unknown> | undefined =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined
    // A command launched from a workspace revision that another agent's work
    // advanced while it queued (parallel bashers) is refused at launch with a
    // stale-authority "Action basis changed". It never started, and the
    // runtime refreshed this agent's workspace state, so one retry re-issues
    // it against the current revision. Other refusals are reported as-is.
    const firstPart = resumed?.toolResult?.length === 1 ? resumed.toolResult[0] : undefined
    const firstRefusal = asRecord(
      asRecord(firstPart?.type === 'json' ? firstPart.value : undefined)?.executionRefusal,
    )
    if (
      firstRefusal?.ok === false &&
      firstRefusal.reason === 'stale-authority' &&
      typeof firstRefusal.cause === 'string' &&
      firstRefusal.cause.startsWith('Action basis changed')
    ) {
      resumed = yield terminalCall
    }
    const parts = resumed?.toolResult
    const part = parts?.[0]
    const value = part?.type === 'json' ? part.value : undefined
    const record = parts?.length === 1 ? asRecord(value) : undefined
    const native = record ?? {}
    // Receipt fields are not parsed from stdout, stderr or error prose.
    const refusal = asRecord(native.executionRefusal)
    const cleanup = asRecord(native.processCleanup)
    const cleanupOutput = asRecord(cleanup?.output)
    const exitCode = native.exitCode
    const hasJob =
      native.backgroundProcessStatus === 'running' &&
      typeof native.jobId === 'string' &&
      typeof native.processId === 'number' &&
      native.processId > 0
    const claim = asRecord(native.executionStatus)
    const nonExitKinds = [
      'refused',
      'failed-to-start',
      'timed-out',
      'cancelled',
      'background-started',
      'cleanup-uncertain',
      'output-limit',
      'log-failed',
      'signalled',
      'missing',
      'malformed',
      'legacy-unclassified',
    ] as const
    const claimedNonExit = nonExitKinds.find((kind) => claim?.kind === kind)
    const verifiedLog =
      record?.command === command &&
      claim?.version === 1 &&
      (claimedNonExit !== undefined ||
        (claim.kind === 'exited' && claim.source === 'host')) &&
      native.logPersisted === true &&
      native.logError === undefined &&
      typeof native.logComplete === 'boolean' &&
      typeof native.fullLogPath === 'string' &&
      native.fullLogPath.length > 0 &&
      typeof native.logBytes === 'number' &&
      Number.isSafeInteger(native.logBytes) &&
      native.logBytes > 0

    const legacyKind =
      native.processCleanup !== undefined &&
      (cleanup?.status !== 'complete' ||
        cleanup.satisfiesSelectedTier === false)
        ? 'cleanup-uncertain'
        : native.timedOut === true || refusal?.reason === 'deadline-exhausted'
          ? 'timed-out'
          : refusal?.reason === 'cancelled'
            ? 'cancelled'
            : native.spawnFailed === true
              ? 'failed-to-start'
              : native.permissionDenied === true ||
                  native.safetyPreflightFailed === true ||
                  refusal?.ok === false
                ? 'refused'
                : cleanup?.trigger === 'output-limit'
                  ? 'output-limit'
                  : native.logPersisted === false ||
                      native.logError !== undefined
                    ? 'log-failed'
                    : cleanupOutput?.complete === false ||
                        native.logComplete === false
                      ? 'missing'
                      : native.executionSignal !== undefined
                        ? 'signalled'
                        : hasJob
                          ? 'background-started'
                          : 'legacy-unclassified'
    const validFlags = [
      'timedOut',
      'spawnFailed',
      'permissionDenied',
      'safetyPreflightFailed',
      'logPersisted',
      'logComplete',
    ].every(
      (key) => native[key] === undefined || typeof native[key] === 'boolean',
    )
    const provesExit =
      validFlags &&
      legacyKind === 'legacy-unclassified' &&
      typeof exitCode === 'number' &&
      Number.isSafeInteger(exitCode) &&
      exitCode >= 0 &&
      native.errorMessage === undefined &&
      native.executionRefusal === undefined &&
      process_type !== 'BACKGROUND' &&
      native.backgroundProcessStatus === undefined &&
      native.executionWaitStatusSource !== 'bwrap-status-ambiguous' &&
      native.executionWaitStatusSource !== 'not-observed' &&
      native.status !== 'unknown' &&
      !(native.status === 'failed' && exitCode === 0) &&
      native.success !== false
    let executionStatus: TerminalExecutionStatus
    if (!part) executionStatus = { version: 1, kind: 'missing' }
    else if (
      !record ||
      (native.command !== undefined && native.command !== command)
    ) {
      executionStatus = { version: 1, kind: 'malformed' }
    } else if (native.executionStatus !== undefined) {
      if (
        claim?.version === 1 &&
        claimedNonExit &&
        (claimedNonExit !== 'background-started' || hasJob)
      ) {
        executionStatus = { version: 1, kind: claimedNonExit }
      } else if (
        claim?.version === 1 &&
        claim.kind === 'exited' &&
        provesExit &&
        exitCode === claim.exitCode &&
        (claim.source === 'host' || claim.source === 'legacy-exit-code')
      ) {
        executionStatus =
          claim.source === 'host' &&
          (shouldSaveFullLog || native.logPersisted === true) &&
          !verifiedLog
            ? { version: 1, kind: 'missing' }
            : { version: 1, kind: 'exited', exitCode, source: claim.source }
      } else executionStatus = { version: 1, kind: 'malformed' }
    } else
      executionStatus = provesExit
        ? { version: 1, kind: 'exited', exitCode, source: 'legacy-exit-code' }
        : { version: 1, kind: legacyKind }

    const truncate = (text: string, limit: number) =>
      text.length <= limit
        ? text
        : `${text.slice(0, limit * 0.6)}\n…[truncated]…\n${text.slice(-limit * 0.4)}`
    const terminalReceipt = { ...native }
    for (const key of [
      'stdout',
      'stderr',
      'stdoutExcerpt',
      'stderrExcerpt',
      'message',
      'errorMessage',
    ]) {
      const field = terminalReceipt[key]
      if (typeof field === 'string')
        terminalReceipt[key] = truncate(field, 50_000)
    }
    // Only the host can publish log custody. Legacy shell output and raw
    // pre-announced paths are not promoted to artifact references.
    delete terminalReceipt.fullLogRetained
    if (
      !verifiedLog ||
      executionStatus.kind === 'malformed' ||
      executionStatus.kind === 'refused'
    ) {
      delete terminalReceipt.fullLogPath
      delete terminalReceipt.logBytes
      if (terminalReceipt.logPersisted === true)
        delete terminalReceipt.logPersisted
      delete terminalReceipt.logComplete
    }
    const data: Record<string, unknown> = {
      ...terminalReceipt,
      command,
      executionStatus,
      ...(typeof params?.evidence_request_id === 'string' && {
        evidenceRequestId: params.evidence_request_id,
      }),
      ...(record && { terminalReceipt }),
      ...(terminalReceipt.fullLogPath && terminalReceipt.logComplete === true
        ? { fullLogRetained: true }
        : {}),
      ...(typeof value === 'string' && { message: truncate(value, 50_000) }),
      ...(executionStatus.kind !== 'exited' &&
      executionStatus.kind !== 'background-started' &&
      typeof terminalReceipt.errorMessage !== 'string'
        ? {
            errorMessage: `No confirmed terminal exit (${executionStatus.kind}).`,
          }
        : {}),
    }
    if (!summary) {
      yield {
        toolName: 'set_output',
        input: { data },
        includeToolCall: false,
      } as ToolCall<'set_output'>
      return
    }

    // Extract from bounded output only. Never execute caller-supplied regexes
    // or inject a filter into the command, so extraction cannot affect exit.
    const callerPattern =
      typeof params?.failure_pattern === 'string'
        ? params.failure_pattern
        : undefined
    const alternatives = callerPattern
      ?.slice(0, 512)
      .split('|')
      .filter(Boolean)
      .map((item) => ({
        start: item.startsWith('^'),
        end: item.endsWith('$'),
        text: item
          .replace(/^\^|\$$/g, '')
          .replace(/\\([()|.^$*+?{}\[\]\\])/g, '$1'),
      }))
    const focusWords = [
      ...new Set(
        summary
          .slice(0, 1_000)
          .toLowerCase()
          .match(/[a-z0-9_]{3,}/g) ?? [],
      ),
    ].filter(
      (word) =>
        !/^(about|extract|from|information|list|output|show|summarize|summary|that|the|what|with)$/.test(
          word,
        ),
    )
    const statusTerms =
      /\b(status|results?|tests?|passes?|counts?|summary|startup|health)\b/i.test(
        summary,
      )
    const failureTerms =
      /\b(fail(?:ure|ures|ed)?|errors?|panic|broken)\b/i.test(summary)
    const failLine =
      /\b(?:fail(?:ure|ures|ed)?|error|panic|expected|received|not ok|exception|unhandled)\b/i
    const lines = [
      terminalReceipt.stdout,
      terminalReceipt.stderr,
      terminalReceipt.stdoutExcerpt,
      terminalReceipt.stderrExcerpt,
      data.errorMessage,
      data.message,
    ]
      .filter((field): field is string => typeof field === 'string')
      .join('\n')
      .split('\n')
      .map((line) => line.trimEnd())
      .filter((line) => line.trim())
    const requested = params?.max_failure_lines
    const cap =
      typeof requested === 'number' && Number.isFinite(requested)
        ? Math.min(1_000, Math.max(1, Math.floor(requested)))
        : 120
    const window = (items: string[], limit: number) => {
      if (items.length <= limit) return items
      const head = Math.floor(limit * 0.6)
      return [...items.slice(0, head), ...items.slice(-(limit - head))]
    }
    const selected = lines.filter((line) => {
      if (alternatives?.length)
        return alternatives.some(
          ({ text, start, end }) =>
            text &&
            (start && end
              ? line === text
              : start
                ? line.startsWith(text)
                : end
                  ? line.endsWith(text)
                  : line.includes(text)),
        )
      return (
        focusWords.some((word) => line.toLowerCase().includes(word)) ||
        ((failureTerms || shouldSaveFullLog) && failLine.test(line)) ||
        (statusTerms &&
          /\b(?:pass(?:ed|es)?|fail(?:ed|ures?)?|error|test(?:s|ed)?|ok|ready|running|started|stopped|total|success)\b/i.test(
            line,
          )) ||
        (/\b(files?|paths?|directories|artifacts?)\b/i.test(summary) &&
          /\w[/.][\w./-]+/.test(line))
      )
    })
    const fallbackUsed = selected.length === 0
    const extractedLines = window(
      fallbackUsed ? lines.slice(0, 12) : selected,
      cap,
    ).map((line) => truncate(line, 1_000))
    const omittedLineCount = lines.length - extractedLines.length
    const rawOutputInline =
      callerPattern === undefined
        ? window(lines, 80).map((line) => truncate(line, 1_000))
        : []
    if (rawOutputInline.length !== 0 && lines.length > 80) {
      rawOutputInline.splice(
        48,
        0,
        `[... ${lines.length - 80} line(s) truncated ...]`,
      )
    }
    const message = [
      `Command: ${command}`,
      `Requested summary: ${summary}`,
      `Execution status: ${executionStatus.kind}`,
      typeof exitCode === 'number' ? `Exit code: ${exitCode}` : undefined,
      typeof data.startingCwd === 'string'
        ? `Starting CWD: ${data.startingCwd}`
        : undefined,
      typeof data.jobId === 'string' ? `Job ID: ${data.jobId}` : undefined,
      typeof data.backgroundProcessStatus === 'string'
        ? `Background status: ${data.backgroundProcessStatus}`
        : undefined,
      typeof data.logFile === 'string'
        ? `Log file: ${data.logFile}`
        : undefined,
      terminalReceipt.fullLogPath
        ? `${terminalReceipt.logComplete ? 'Full' : 'Partial'} host log retained: ${terminalReceipt.fullLogPath}`
        : undefined,
      typeof terminalReceipt.logError === 'string'
        ? terminalReceipt.logError
        : undefined,
      ...extractedLines,
      ...(rawOutputInline.length > 0
        ? ['Inline raw output (head + tail):', ...rawOutputInline]
        : []),
      omittedLineCount > 0
        ? `[omitted ${omittedLineCount} non-matching or excess line(s)]`
        : undefined,
    ]
      .filter((line): line is string => typeof line === 'string')
      .join('\n')
    yield {
      toolName: 'set_output',
      input: {
        data: {
          ...data,
          requestedSummary: summary,
          message,
          extractedLines,
          omittedLineCount,
          fallbackUsed,
          ...(rawOutputInline.length > 0 ? { rawOutputInline } : {}),
        },
      },
      includeToolCall: false,
    } as ToolCall<'set_output'>
  },
}

export default basher
