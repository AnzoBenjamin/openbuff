import fs from 'node:fs'
import path from 'node:path'

/** Reject the unsupported runtime before these fixtures' child processes start. */
export function assertProjectBun(sdkRoot: string): void {
  const projectRoot = path.resolve(sdkRoot, '..')
  const required = fs.readFileSync(path.join(projectRoot, '.bun-version'), 'utf8').trim()
  const manifest = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')) as {
    engines?: { bun?: unknown }
  }
  if (manifest.engines?.bun !== required) {
    throw new Error('The repository .bun-version and package.json engines.bun must agree.')
  }
  const actual = process.versions.bun
  if (actual !== required) {
    throw new Error(
      `These SDK fixtures require Bun ${required}; received ${actual ?? process.version}. ` +
      `Current executable: ${process.execPath}. ` +
      'Use the repository-pinned Bun so SDK import mappings and HTTP client-error handling run as intended.',
    )
  }
}
