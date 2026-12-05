import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'

/** Full technical references; guides may localize example prompts separately. */
export const translationPairs = [
  ['docs/getting-started.md', 'docs/getting-started.zh-CN.md'],
  ['docs/configuration.md', 'docs/configuration.zh-CN.md'],
  ['docs/local-mode.md', 'docs/local-mode.zh-CN.md'],
  ['docs/environment-variables.md', 'docs/environment-variables.zh-CN.md'],
  ['docs/agents-and-tools.md', 'docs/agents-and-tools.zh-CN.md'],
  ['docs/deterministic-edit-system.md', 'docs/deterministic-edit-system.zh-CN.md'],
  ['docs/repository-intelligence.md', 'docs/repository-intelligence.zh-CN.md'],
  ['docs/architecture.md', 'docs/architecture.zh-CN.md'],
  ['docs/request-flow.md', 'docs/request-flow.zh-CN.md'],
  ['docs/development.md', 'docs/development.zh-CN.md'],
  ['docs/testing.md', 'docs/testing.zh-CN.md'],
  ['docs/codebuff-to-openbuff-migration.md', 'docs/codebuff-to-openbuff-migration.zh-CN.md'],
  ['docs/authentication.md', 'docs/authentication.zh-CN.md'],
  ['docs/memory-v1-removal-readiness.md', 'docs/memory-v1-removal-readiness.zh-CN.md'],
  ['docs/openbuff-provider-model-setup-ux.md', 'docs/openbuff-provider-model-setup-ux.zh-CN.md'],
  ['docs/goal.md', 'docs/goal.zh-CN.md'],
  ['sdk/README.md', 'sdk/README.zh-CN.md'],
  ['cli/README.md', 'cli/README.zh-CN.md'],
  ['CONTRIBUTING.md', 'docs/contributing.zh-CN.md'],
  ['docs/design/cli-overhaul/README.md', 'docs/design/cli-overhaul/README.zh-CN.md'],
] as const

export function documentStructure(text: string) {
  const headings: number[] = []
  const fences: string[] = []
  const prose: string[] = []
  let marker: string | undefined
  let block: string[] = []
  for (const line of text.split('\n')) {
    if (marker) {
      block.push(line)
      if (new RegExp(`^\\s{0,8}${marker[0]}{${marker.length},}\\s*$`).test(line)) {
        fences.push(block.join('\n'))
        marker = undefined
        block = []
      }
      continue
    }
    const opening = /^\s{0,8}(`{3,}|~{3,})/.exec(line)
    if (opening) {
      marker = opening[1]
      block = [line]
      continue
    }
    prose.push(line)
    const heading = /^(#{1,6})\s+/.exec(line)
    if (heading) headings.push(heading[1].length)
  }
  if (marker) throw new Error('Unclosed Markdown fence')
  const inlineCode = [...prose.join('\n').matchAll(/(?<!`)(`+)(?!`)([\s\S]*?)\1(?!`)/g)]
    .map((match) => match[2].replace(/\s+/g, ' ')).sort()
  return { headings, fences, inlineCode }
}

export function sourceDigest(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dir, '..')
  const errors: string[] = []
  let sections = 0, examples = 0
  for (const [source, translated] of translationPairs) {
    try {
      const original = readFileSync(path.join(root, source), 'utf8')
      const chinese = readFileSync(path.join(root, translated), 'utf8')
      const a = documentStructure(original), b = documentStructure(chinese)
      sections += a.headings.length
      examples += a.fences.length
      if (JSON.stringify(a.headings) !== JSON.stringify(b.headings))
        errors.push(`${translated}: heading levels/order differ from ${source}`)
      if (JSON.stringify(a.fences) !== JSON.stringify(b.fences))
        errors.push(`${translated}: fenced examples differ from ${source}`)
      if (JSON.stringify(a.inlineCode) !== JSON.stringify(b.inlineCode))
        errors.push(`${translated}: inline code names/counts differ from ${source}`)
      const expected = `<!-- translation-source: ${source}; sha256: ${sourceDigest(original)} -->`
      if (!chinese.includes(expected)) errors.push(`${translated}: source changed; review and refresh the translation source digest`)
    } catch (error) {
      errors.push(`${translated}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (errors.length) {
    console.error(errors.join('\n'))
    process.exitCode = 1
  } else {
    console.log(`Translation parity passed: ${translationPairs.length} references, ${sections} sections, ${examples} identical fenced examples, current source digests.`)
  }
}
