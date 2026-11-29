import { Command, Option } from 'commander'

import type { ProviderConfigEditScope } from '@openbuff/sdk'

type OutputOptions = { cwd?: string; json: boolean }
type WriteOptions = OutputOptions & {
  scope: ProviderConfigEditScope
  dryRun: boolean
  replace: boolean
}

export type ProviderCommandArgs =
  | (OutputOptions & { action: 'status'; model?: string })
  | (OutputOptions & { action: 'doctor'; model?: string; catalog?: string; account?: string; inference?: boolean })
  | (WriteOptions & { action: 'add'; preset: string; setDefault: boolean })
  | (WriteOptions & {
      action: 'account'
      providerId: string
      accountId: string
      keyEnv?: string
      keyStdin: boolean
      quotaGroup?: string
    })
  | (WriteOptions & {
      action: 'route'
      routeId: string
      candidates: string[]
      setDefault: boolean
    })

function withOutput(command: Command): Command {
  return command
    .option('--cwd <directory>', 'Project directory (default: current directory)')
    .option('--json', 'Print a single redacted JSON result', false)
    .allowExcessArguments(false)
}

function withWrites(command: Command): Command {
  return withOutput(command)
    .addOption(new Option('--scope <scope>', 'Config destination').choices(['global', 'project', 'explicit']).makeOptionMandatory())
    .option('--dry-run', 'Preview without writing or reading stdin', false)
    .option('--replace', 'Allow replacing an existing definition in the destination', false)
}

export function parseProviderCommandArgs(args: string[], exitOverride?: boolean): ProviderCommandArgs {
  const program = new Command('openbuff provider')
    .description('Inspect and configure BYOK providers, named accounts, and ordered model routes')
    .allowExcessArguments(false)
    .addHelpText('after', '\nBare `openbuff provider` shows read-only status. Mutations require an explicit --scope.\nUse `/setup` in the TUI for guided setup. No key values are accepted as command-line arguments.')
  if (exitOverride) program.exitOverride()
  let result: ProviderCommandArgs | undefined
  withOutput(program.command('status', { isDefault: true }))
    .description('List effective configuration, routes, and credential readiness')
    .option('--model <route>', 'Inspect a particular provider/model or route:<name>')
    .action((options: OutputOptions & { model?: string }) => { result = { action: 'status', ...options } })
  withOutput(program.command('doctor'))
    .description('Check route readiness locally; only explicit test options send network traffic')
    .option('--model <route>', 'Inspect a particular provider/model or route:<name>')
    .addOption(new Option('--catalog <provider-id>', 'Fetch a model catalog without starting inference').conflicts('inference'))
    .option('--account <account-id>', 'Named account to use for --catalog')
    .addOption(new Option('--inference', 'Send one short test prompt; may use quota or incur a charge').conflicts('catalog'))
    .action((options: OutputOptions & { model?: string; catalog?: string; account?: string; inference?: boolean }, command: Command) => {
      if (options.account && !options.catalog) command.error('--account requires --catalog.')
      result = { action: 'doctor', ...options }
    })
  withWrites(program.command('add <preset>'))
    .description('Add a provider preset without changing the working default')
    .option('--set-default', 'Make the preset model the default', false)
    .action((preset: string, options: WriteOptions & { setDefault: boolean }) => { result = { action: 'add', preset, ...options } })

  withWrites(program.command('account <provider-id> <account-id>'))
    .description('Add or update a named API-key account for an existing provider')
    .addOption(new Option('--key-env <name>', 'Name of an environment variable (not its value)').conflicts('keyStdin'))
    .addOption(new Option('--key-stdin', 'Read the key from redirected stdin; store it only in the local credential store').conflicts('keyEnv').default(false))
    .option('--quota-group <name>', 'Describe accounts that share a quota')
    .action((providerId: string, accountId: string, options: WriteOptions & { keyEnv?: string; keyStdin: boolean; quotaGroup?: string }, command: Command) => {
      if (!options.keyEnv && !options.keyStdin) command.error('Specify --key-env <name> or --key-stdin.')
      if (options.keyStdin && options.scope === 'project') command.error('--key-stdin requires global or explicit user configuration. Select the resulting account from a project route.')
      result = { action: 'account', providerId, accountId, ...options }
    })

  withWrites(program.command('route <route-id>'))
    .description('Set an ordered route; repeat --candidate from primary to last backup')
    .requiredOption('--candidate <target>', 'provider/model or JSON with provider, model, optional api and account', (candidate: string, prior: string[]) => [...prior, candidate], [])
    .option('--set-default', 'Make route:<route-id> the default', false)
    .action((routeId: string, options: WriteOptions & { candidate: string[]; setDefault: boolean }, command: Command) => {
      const { candidate, ...rest } = options
      if (candidate.length === 0) command.error('Specify at least one --candidate.')
      result = { action: 'route', routeId, candidates: candidate, ...rest }
    })

  program.parse(args, { from: 'user' })
  if (!result) program.error('Specify a provider action or run `openbuff provider --help`.')
  return result!
}
