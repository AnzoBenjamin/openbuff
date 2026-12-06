export function formatChangePreview(before: string, after: string): string {
  const oldLines = before.split(/\r\n|\r|\n/), newLines = after.split(/\r\n|\r|\n/)
  let start = 0
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++
  let oldEnd = oldLines.length - 1, newEnd = newLines.length - 1
  while (oldEnd >= start && newEnd >= start && oldLines[oldEnd] === newLines[newEnd]) { oldEnd--; newEnd-- }
  if (start === oldLines.length && start === newLines.length) return 'No text changes.'
  const rows = [`@@ line ${start + 1} @@`]
  for (const line of oldLines.slice(start, oldEnd + 1).slice(0, 8)) rows.push(`- ${line}`)
  for (const line of newLines.slice(start, newEnd + 1).slice(0, 8)) rows.push(`+ ${line}`)
  if (oldEnd - start >= 8 || newEnd - start >= 8) rows.push('… preview limited to 8 changed lines per side')
  return rows.join('\n')
}
