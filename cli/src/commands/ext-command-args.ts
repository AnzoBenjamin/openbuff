/** SDK-free: imported by cli-args.ts before any SDK module loads. */
export type ExtCommandArgs =
  | { action: 'list'; json: boolean }
  | { action: 'enable' | 'disable'; name: string; kind?: 'skill' | 'mcp' }
  | { action: 'grant'; server: string; tools: '*' | string[] }
  | { action: 'revoke'; server: string; tools?: string[] }
  | { action: 'probe'; server: string; json: boolean }
  | { action: 'help'; error?: string }

/** Parse argv after the leading `ext` token. */
export function parseExtArgs(rest: string[]): { args: ExtCommandArgs; global: boolean; trust: boolean } {
  const flags = new Set(rest.filter((a) => a.startsWith('--')))
  const pos = rest.filter((a) => !a.startsWith('--'))
  const global = flags.has('--global')
  const trust = flags.has('--trust-project-agents')
  const json = flags.has('--json')
  const [cmd, name, ...more] = pos
  const need = (what: string): ExtCommandArgs => ({ action: 'help', error: `openbuff ext ${cmd}: missing ${what}` })
  let args: ExtCommandArgs
  switch (cmd) {
    case undefined: case 'help': args = { action: 'help' }; break
    case 'list': args = { action: 'list', json }; break
    case 'enable': case 'disable':
      args = !name ? need('<name>') : {
        action: cmd, name,
        ...(flags.has('--skill') ? { kind: 'skill' as const } : flags.has('--mcp') ? { kind: 'mcp' as const } : {}),
      }
      break
    case 'grant':
      args = !name ? need('<server>')
        : flags.has('--all') ? { action: 'grant', server: name, tools: '*' }
        : more.length ? { action: 'grant', server: name, tools: more }
        : need('<tool...> or --all')
      break
    case 'revoke':
      args = !name ? need('<server>') : { action: 'revoke', server: name, ...(more.length ? { tools: more } : {}) }
      break
    case 'probe': args = !name ? need('<server>') : { action: 'probe', server: name, json }; break
    default: args = { action: 'help', error: `Unknown ext command '${cmd}'` }
  }
  return { args, global, trust }
}
