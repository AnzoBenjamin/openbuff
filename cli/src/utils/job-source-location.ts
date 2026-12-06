import { hasWin32AliasedSegment } from '@codebuff/common/util/project-path-containment'

export type JobSourceLocation = { path: string; line: number }

// Recognize a single explicit absolute coordinate, not a cwd-relative guess,
// URL, traversal, or suffix inside a path token. Quotes allow spaces in paths.
export function parseJobSourceLocation(
  outputLine: string,
  root: string,
  windows = process.platform === 'win32',
): JobSourceLocation | undefined {
  const controls = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\p{Cf}]/u
  if (outputLine.length > 16_384 || controls.test(outputLine) || controls.test(root)) return

  const absolute = (value: string, isRoot = false) => {
    if (value.includes('\t')) return
    if (windows) {
      if (!/^[a-z]:[\\/]/i.test(value) || /[<>"|?*]/.test(value)) return
      value = value[0]!.toUpperCase() + value.slice(1).replaceAll('\\', '/')
    } else if (!value.startsWith('/') || value.includes('\\')) return
    const volumeLength = windows ? 3 : 1
    let rest = value.slice(volumeLength)
    if (isRoot && rest.endsWith('/') && rest.length > 1) rest = rest.slice(0, -1)
    if (!rest && !isRoot) return
    if (rest && rest.split('/').some((part) => !part || part === '.' || part === '..' || part.includes(':'))) return
    if (windows && hasWin32AliasedSegment(rest)) return
    return value.slice(0, volumeLength) + rest
  }
  const base = absolute(root, true)
  if (!base) return

  let found: { absolutePath: string; line: number } | undefined
  const tokens = /(?:"[^"]*"|'[^']*'|[^\s()[\]"'])+|["']/g
  for (const match of outputLine.matchAll(tokens)) {
    let token = match[0]
    if (token === '"' || token === "'") return // unmatched quote; do not read its apparent contents
    token = token.replace(/[:,;]$/, '')
    const unquote = (value: string) => /^(?:"[^"]*"|'[^']*')$/.test(value) ? value.slice(1, -1) : undefined
    const quotedLocation = unquote(token)
    const coordinate = /^(.*?):([0-9]+)(?::([0-9]+))?$/.exec(quotedLocation ?? token)
    if (!coordinate) continue
    const spelling = coordinate[1]!
    const path = quotedLocation !== undefined ? spelling
      : unquote(spelling) ?? (/^[\p{L}\p{N}\p{M}._@+~:/\\-]+$/u.test(spelling) ? spelling : '')
    const absolutePath = absolute(path)
    if (!absolutePath) continue
    const line = Number(coordinate[2])
    const column = coordinate[3] === undefined ? 1 : Number(coordinate[3])
    if (found || !Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 1) return
    found = { absolutePath, line }
  }

  const prefix = base.endsWith('/') ? base : `${base}/`
  if (!found?.absolutePath.startsWith(prefix)) return undefined
  return { path: found.absolutePath.slice(prefix.length), line: found.line }
}
