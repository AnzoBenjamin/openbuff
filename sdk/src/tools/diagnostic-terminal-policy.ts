import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'

import { isMandatorySensitiveReadPath } from '@codebuff/common/util/sensitive-paths'

// These are the debugger's canonical, literal, file-selected vectors. This
// checks the executable/arguments before dispatch, not the effects of project
// tests. The captured host policy, approval and PLAN's native enforcement are
// still required. Do not use this as an allow/approval result by itself.
export function scopedDiagnosticAdmissionError({ command, cwd = '.', projectRoot }: {
  command: string
  cwd?: string
  projectRoot: string
}): string | undefined {
  const invalidVector = 'diagnostics require a supported runner and exact project-relative test files (no shell composition or extra flags)'
  const pathWord = (value: string) => value.length <= 256 && value.split('/').every(part =>
    /^[\w@.][\w@. +()-]*$/.test(part) && part !== '.' && part !== '..' &&
    !isMandatorySensitiveReadPath(part))
  if (command.length > 8192 || /[\x00-\x1f\x7f]/.test(command)) return invalidVector
  const match = /^(bun test|node --test|pytest|python3? -m pytest)((?: '\.\/[^']+')+)$/.exec(command)
  if (!match) return invalidVector
  const operands = Array.from(match[2]!.matchAll(/ '\.\/([^']+)'/g), entry => entry[1]!)
  if (operands.length + match[1]!.split(' ').length > 24) return invalidVector
  const files: string[] = []
  for (const operand of operands) {
    const [file, ...cases] = operand.split('::')
    if (!file || !pathWord(file) || cases.length > 2 ||
      (cases.length > 0 && !match[1]!.endsWith('pytest')) || cases.some(name => !/^[\w][\w.-]*$/.test(name))) return invalidVector
    files.push(file)
  }
  const invalidCwd = 'diagnostic cwd must be an existing project-relative directory, without alias or traversal'
  if (cwd !== '.' && (/[\x00-\x1f\x7f]/.test(cwd) || !pathWord(cwd))) return invalidCwd
  let base: string
  try {
    const root = realpathSync(projectRoot)
    base = path.join(root, cwd)
    if (base !== realpathSync(base) || !lstatSync(base).isDirectory()) return invalidCwd
  } catch {
    return invalidCwd
  }
  for (const file of files) {
    const candidate = path.join(base, file)
    try {
      const info = lstatSync(candidate)
      if (candidate === realpathSync(candidate) && info.isFile() && info.nlink === 1 && !isMandatorySensitiveReadPath(path.join(cwd, file))) continue
    } catch {
      // A missing target is not permission to run a wider test selection.
    }
    return 'diagnostic test selection must be an existing project file, without alias or traversal'
  }
  return undefined
}
