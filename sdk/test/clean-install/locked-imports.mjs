// Load before each Node probe in the clean consumer. A hoisted transitive
// is not a declaration by the SDK, even if Node can physically resolve it.
import { readFileSync } from 'node:fs'
import { isBuiltin, registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = new URL('./', import.meta.url)
const dist = new URL('node_modules/@openbuff/sdk/dist/', root)
const { dependencies } = JSON.parse(readFileSync(new URL('../package.json', dist), 'utf8'))
const violations = new Set()
function refuse(message) {
  violations.add(message)
  throw new Error(message)
}

registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(dist.href) && !isBuiltin(specifier) &&
        !specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.startsWith('file:')) {
      const name = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
      if (!Object.hasOwn(dependencies, name)) refuse(`Undeclared SDK runtime import: ${specifier}`)
    }
    const result = next(specifier, context)
    if (!result.url.startsWith('node:') && !result.url.startsWith(root.href)) {
      refuse(`Module resolved outside clean SDK consumer: ${result.url}`)
    }
    return result
  },
})

// Conditional fallback code can catch a resolution error; even then the
// probe must not report a successful undeclared lookup.
process.once('exit', () => {
  if (violations.size === 0) return
  for (const message of violations) console.error(`${fileURLToPath(root)}: ${message}`)
  process.exitCode = 1
})
