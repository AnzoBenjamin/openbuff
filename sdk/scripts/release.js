#!/usr/bin/env node

// Keep the former entrypoint, but do not let a bare local release re-pack a
// different artifact or alter the package version as a side effect.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const directory = fileURLToPath(new URL('.', import.meta.url))

const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--dry-run') {
  const result = spawnSync('bun', ['--no-env-file', '--no-install', 'run', join(directory, 'verify.ts')], {
    cwd: join(directory, '..'), stdio: 'inherit',
  })
  if (result.error) console.error(result.error.message)
  process.exitCode = result.status ?? 1
} else {
  console.error('The legacy source-directory publisher is disabled. Use the SDK release workflow to publish an exact, verified candidate. Pass --dry-run for local verification only.')
  process.exitCode = args.includes('--help') ? 0 : 1
}
