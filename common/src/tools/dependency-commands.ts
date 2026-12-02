/** Exact argv shapes for the dependency role. These are a lexical ceiling,
 * not a grant of approval, workspace ownership, or a package-script sandbox. */
export function createDependencyCommandPolicy() {
  // This factory is also serialized into the stock dependency generator.
  // Keep its runtime references local (or standard JS builtins).
  const dependencyOperations = ['add', 'remove', 'sync', 'restore', 'update'] as const
  type Operation = (typeof dependencyOperations)[number]
  type OperandMode = 'none' | 'one' | 'named' | 'optional' | 'all' | 'uv'
  type Command = readonly [head: string, operands?: OperandMode]
  const install = (head: string) => ({ sync: [head], restore: [head] }) as const
  const installUpdate = (installHead: string, updateHead: string) =>
    ({ ...install(installHead), update: [updateHead, 'optional'] }) as const

  const commands = {
    npm: {
      add: ['npm install', 'named'],
      remove: ['npm remove', 'named'],
      ...installUpdate('npm install', 'npm update'),
    },
    pnpm: {
      add: ['pnpm add', 'named'],
      remove: ['pnpm remove', 'named'],
      ...installUpdate('pnpm install', 'pnpm update'),
    },
    // Classic upgrade and Berry's project-wide up are not interchangeable.
    yarn: {
      add: ['yarn add', 'named'],
      remove: ['yarn remove', 'named'],
      ...install('yarn install'),
    },
    bun: {
      add: ['bun add', 'named'],
      remove: ['bun remove', 'named'],
      ...installUpdate('bun install', 'bun update'),
    },
    uv: {
      add: ['uv add', 'named'],
      remove: ['uv remove', 'named'],
      ...install('uv sync'),
      update: ['uv sync', 'uv'],
    },
    poetry: {
      add: ['poetry add', 'named'],
      remove: ['poetry remove', 'named'],
      sync: ['poetry install --sync'],
      restore: ['poetry install'],
      update: ['poetry update', 'optional'],
    },
    pip: { add: ['pip install', 'named'], remove: ['pip uninstall -y', 'named'] },
    cargo: {
      add: ['cargo add', 'named'],
      remove: ['cargo rm', 'named'],
      ...installUpdate('cargo fetch', 'cargo update'),
    },
    go: {
      add: ['go get', 'named'],
      sync: ['go mod tidy'],
      restore: ['go mod download'],
      update: ['go get', 'named'],
    },
    dotnet: {
      add: ['dotnet add package', 'one'],
      remove: ['dotnet remove package', 'one'],
      restore: ['dotnet restore'],
    },
    bundler: {
      add: ['bundle add', 'named'],
      remove: ['bundle remove', 'named'],
      ...install('bundle install'),
      update: ['bundle update', 'all'],
    },
    composer: {
      add: ['composer require', 'named'],
      remove: ['composer remove', 'named'],
      ...installUpdate('composer install', 'composer update'),
    },
    swift: { ...install('swift package resolve'), update: ['swift package update'] },
    dart: {
      add: ['dart pub add', 'named'],
      remove: ['dart pub remove', 'named'],
      ...installUpdate('dart pub get', 'dart pub upgrade'),
    },
    flutter: {
      add: ['flutter pub add', 'named'],
      remove: ['flutter pub remove', 'named'],
      ...installUpdate('flutter pub get', 'flutter pub upgrade'),
    },
    mix: { ...install('mix deps.get'), update: ['mix deps.update', 'all'] },
    maven: install('mvn dependency:resolve'),
    // A repo-provided wrapper is arbitrary project code, not an executable
    // authenticated by a command spelling. Do not allow it via this profile.
    gradle: install('gradle dependencies'),
  } as const satisfies Record<string, Partial<Record<Operation, Command>>>

  type Manager = keyof typeof commands
  const dependencyManagers = Object.keys(commands) as Manager[]
  const table: Record<Manager, Partial<Record<Operation, Command>>> = commands
  const maxPackages = 64
  const maxCommandLength = 16_384
  const name = '[a-zA-Z0-9][a-zA-Z0-9._-]*'
  const simpleName = new RegExp(`^${name}$`)
  const workspaceName = new RegExp(`^(?:@${name}/)?${name}$`)
  const version = '(?:[a-zA-Z0-9]|[~^][0-9])[a-zA-Z0-9.+_-]*'
  const nodeSpec = new RegExp(`^(?:@${name}/)?${name}(?:@${version})?$`)
  const goSpec = new RegExp(
    `^[a-zA-Z0-9][a-zA-Z0-9._-]*\\.[a-zA-Z0-9_-]+(?:/${name})+(?:@${version})?$`,
  )
  const composerName = new RegExp(`^${name}/${name}$`)
  const composerSpec = new RegExp(`^${name}/${name}(?::${version})?$`)
  const pythonSpec = new RegExp(`^${name}(?:(?:===|==|!=|<=|>=|<|>|~=)${version})?$`)
  const cargoSpec = new RegExp(`^${name}(?:@${version})?$`)

  function supportedDependencyOperations(manager: string) {
    return Object.hasOwn(table, manager) ? Object.keys(table[manager as Manager]) : []
  }

  function isDependencyWorkspaceName(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 214 &&
      !value.includes('...') && workspaceName.test(value)
  }

  function isDependencyPackage(manager: Manager, value: unknown): value is string {
    if (typeof value !== 'string' || value.length > 256 || value.includes('...') ||
      /[\s\0]/.test(value) || /\.(?:tgz|tar|gz|whl|zip|bz2|xz)$/i.test(value)) return false
    switch (manager) {
      case 'npm': case 'pnpm': case 'yarn': case 'bun': return nodeSpec.test(value)
      // go get @none removes the module; it is not an add/update version.
      case 'go': return goSpec.test(value) && !value.endsWith('@none')
      case 'composer': return composerSpec.test(value)
      case 'uv': case 'poetry': case 'pip': return pythonSpec.test(value)
      case 'cargo': return cargoSpec.test(value)
      default: return simpleName.test(value)
    }
  }

  // Scoped sync/restore remain unsupported. pnpm requires a fully qualified
  // name (no scope fallback) and must fail if there is no match.
  function commandHead(manager: Manager, operation: Operation, head: string, workspace?: string) {
    const argv = head.split(' ')
    if (workspace === undefined) return argv
    if (!isDependencyWorkspaceName(workspace) || !['add', 'remove', 'update'].includes(operation))
      return undefined
    if (manager === 'npm') return [...argv, '-w', workspace]
    if (manager === 'pnpm' && workspace.startsWith('@'))
      return ['pnpm', '--filter', workspace, ...argv.slice(1), '--fail-if-no-match']
    if (manager === 'yarn') return ['yarn', 'workspace', workspace, ...argv.slice(1)]
    return undefined
  }

  function dependencyArgv(manager: Manager, operation: Operation, packages: readonly string[], workspace?: string) {
    const entry = Object.hasOwn(table, manager) && Object.hasOwn(table[manager], operation)
      ? table[manager][operation] : undefined
    if (!entry || packages.length > maxPackages ||
      !Array.from(packages).every((value) => isDependencyPackage(manager, value))) return undefined
    // These verbs accept names, not requested version constraints. Do not
    // let a manager strip a qualifier and act on the unqualified name.
    if ((operation === 'remove' || (operation === 'update' && manager !== 'go')) &&
      !packages.every((value) => (['npm', 'pnpm', 'yarn', 'bun'].includes(manager)
        ? workspaceName : manager === 'composer' ? composerName : simpleName).test(value))) return undefined
    const [head, operands = 'none'] = entry
    const argv = commandHead(manager, operation, head, workspace)
    if (!argv) return undefined
    switch (operands) {
      case 'none': return packages.length === 0 ? argv : undefined
      case 'one': return packages.length === 1 ? [...argv, ...packages] : undefined
      case 'named': return packages.length > 0 ? [...argv, ...packages] : undefined
      case 'optional': return [...argv, ...packages]
      case 'all': return [...argv, ...(packages.length > 0 ? packages : ['--all'])]
      case 'uv':
        // These are package upgrades within project sync, not uv workspace
        // selectors. A named upgrade must not turn into an upgrade-all.
        if (packages.length === 0) return [...argv, '--upgrade']
        return packages.every((value) => simpleName.test(value) && /[a-zA-Z0-9]$/.test(value))
          ? [...argv, ...packages.flatMap((value) => ['--upgrade-package', value])] : undefined
    }
  }

  /** Quotes all user-supplied tokens; no package URL/path or option is accepted. */
  function buildDependencyCommand(manager: Manager, operation: Operation, packages: readonly string[], workspace?: string) {
    const argv = dependencyArgv(manager, operation, packages, workspace)
    const workspaceIndex = workspace === undefined ? -1 : manager === 'npm' ? 3 : 2
    const command = argv?.map((value, index) =>
      index === workspaceIndex ||
      (manager === 'uv' && operation === 'update'
        ? argv[index - 1] === '--upgrade-package' : index >= argv.length - packages.length)
        ? `'${value}'` : value,
    ).join(' ')
    return command && command.length <= maxCommandLength ? command : undefined
  }

  function parseLiteralArgv(command: string) {
    if (command.length > maxCommandLength || /[\r\n\0]/.test(command)) return undefined
    // One literal per shell word. No adjacent/escaped fragments, expansions,
    // backticks, globbing or shell syntax. Quoted version operators are inert.
    const word = /(?:'([^']*)'|"([^"\\$`]*)"|([a-zA-Z0-9@._/+^~:=,-]+))(?:[ \t]+|$)/y
    const argv: string[] = []
    const quoted = new Set<number>()
    // Only shell spaces/tabs are insignificant; JS trim() would e.g. remove
    // a BOM attached to the executable word.
    const text = command.replace(/^[ \t]+|[ \t]+$/g, '')
    while (word.lastIndex < text.length) {
      const match = word.exec(text)
      if (!match || argv.length >= 2 * maxPackages + 6) return undefined
      if (match[3] === undefined) quoted.add(argv.length)
      argv.push(match[1] ?? match[2] ?? match[3]!)
    }
    return { argv, quoted }
  }

  /** Decode only commands that round-trip to the exact approved argv. */
  function matchDependencyCommand(command: string) {
    const parsed = parseLiteralArgv(command)
    if (!parsed?.argv.length) return undefined
    const { argv, quoted } = parsed
    const executable = argv[0]
    const manager = (executable === 'bundle' ? 'bundler' : executable === 'mvn' ? 'maven' : executable) as Manager
    if (!Object.hasOwn(table, manager)) return undefined
    const workspace = manager === 'npm' && argv[2] === '-w' ? argv[3]
      : (manager === 'pnpm' && argv[1] === '--filter') || (manager === 'yarn' && argv[1] === 'workspace')
        ? argv[2] : undefined
    for (const operation of dependencyOperations) {
      const entry = table[manager][operation]
      if (!entry) continue
      const head = commandHead(manager, operation, entry[0], workspace)
      const workspaceIndex = workspace === undefined ? -1 : manager === 'npm' ? 3 : 2
      if (!head || head.some((word, index) => argv[index] !== word ||
        (quoted.has(index) && index !== workspaceIndex))) continue
      const tail = argv.slice(head.length)
      const mode = entry[1]
      let packages = tail
      if (mode === 'uv') {
        if (tail.length === 1 && tail[0] === '--upgrade') packages = []
        else if (tail.length > 0 && tail.length % 2 === 0 &&
          tail.every((value, index) => index % 2 === 1 || value === '--upgrade-package'))
          packages = tail.filter((_, index) => index % 2 === 1)
        else continue
      } else if (mode === 'all' && tail.length === 1 && tail[0] === '--all') packages = []
      const approved = dependencyArgv(manager, operation, packages, workspace)
      if (approved?.length === argv.length && approved.every((word, index) =>
        argv[index] === word && (!word.startsWith('-') || !quoted.has(index)))) {
        // Some operations share a vector. This identifies the first matching
        // template, not the caller's semantic intent.
        return { manager, operation, workspace, packages }
      }
    }
    return undefined
  }

  return {
    dependencyOperations, dependencyManagers, supportedDependencyOperations,
    isDependencyPackage, isDependencyWorkspaceName, buildDependencyCommand,
    matchDependencyCommand,
  }
}

export const dependencyCommandPolicy = createDependencyCommandPolicy()
export const {
  dependencyOperations, dependencyManagers, supportedDependencyOperations,
  isDependencyPackage, isDependencyWorkspaceName, buildDependencyCommand,
  matchDependencyCommand,
} = dependencyCommandPolicy
export type DependencyOperation = (typeof dependencyOperations)[number]
export type DependencyManager = (typeof dependencyManagers)[number]
