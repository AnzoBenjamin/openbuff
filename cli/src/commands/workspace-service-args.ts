import { Command } from 'commander'

export type WorkspaceServiceCommandArgs = { cwd?: string; json: boolean } & (
  | { action: 'list' }
  | { action: 'revoke' | 'use' | 'stop'; name: string }
  | {
      action: 'approve'
      name: string
      command: string
      readyLine: string
      allowAgentBorrow?: true
      ports: number[]
    }
)

export function parseWorkspaceServiceCommandArgs(
  args: string[],
  exitOverride?: boolean,
): WorkspaceServiceCommandArgs {
  const help = 'Approve and hold leases on named services in this worktree'
  const command = new Command()
    .name('openbuff service')
    .description(help)
    .allowExcessArguments(false)
  if (exitOverride) command.exitOverride()
  const base = (subcommand: Command) =>
    subcommand
      .option(
        '--cwd <directory>',
        'Exact worktree (default: current directory)',
      )
      .option('--json', 'Print machine-readable status')
      .allowExcessArguments(false)
  let result: WorkspaceServiceCommandArgs | undefined
  type Common = { cwd?: string; json?: boolean }
  const common = (options: Common) => ({
    ...(options.cwd !== undefined && { cwd: options.cwd }),
    json: options.json === true,
  })
  base(command.command('list'))
    .description('List private approvals for this worktree')
    .action((options: Common) => {
      result = { action: 'list', ...common(options) }
    })
  base(command.command('approve'))
    .description('Save an explicit local approval without launching it')
    .argument('<name>')
    .requiredOption('--command <command>', 'Exact shell command you approve')
    .option('--allow-agent-borrow', 'Let admitted agents borrow this service only while it is verified ready')
    .requiredOption(
      '--ready-line <line>',
      'Exact line the owned process emits when ready',
    )
    .option(
      '--port <number>',
      'Reserve a declared worktree service port (repeatable)',
      (input: string, ports: number[]) => {
        const port = Number(input)
        if (
          !/^\d+$/.test(input) ||
          !Number.isInteger(port) ||
          port < 1 ||
          port > 65_535
        ) {
          command.error('--port must be an integer from 1 to 65535')
          throw new Error('Invalid service port')
        }
        return [...ports, port]
      },
      [],
    )
    .action(
      (
        name: string,
        options: Common & {
          command: string
          readyLine: string
          allowAgentBorrow?: boolean
          port: number[]
        },
      ) => {
        result = {
          action: 'approve',
          name,
          command: options.command,
          readyLine: options.readyLine,
          ...(options.allowAgentBorrow === true ? { allowAgentBorrow: true as const } : {}),
          ports: options.port,
          ...common(options),
        }
      },
    )
  for (const action of ['use', 'revoke'] as const) {
    base(command.command(action))
      .description(
        action === 'use'
          ? 'Hold a foreground lease on an approved service'
          : 'Prevent new uses without stopping existing consumers',
      )
      .argument('<name>')
      .action((name: string, options: Common) => {
        result = { action, name, ...common(options) }
      })
  }
  base(command.command('stop'))
    .description('Explicitly stop the exact owned service even if leased')
    .argument('<name>')
    .requiredOption(
      '--force',
      'Acknowledge that this may interrupt other consumers',
    )
    .action((name: string, options: Common) => {
      result = { action: 'stop', name, ...common(options) }
    })
  command.parse(args, { from: 'user' })
  if (!result)
    throw new Error('Choose service approve, use, list, revoke, or stop.')
  return result
}
