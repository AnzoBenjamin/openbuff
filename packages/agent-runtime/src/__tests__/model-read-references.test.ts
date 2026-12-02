import { expect, test } from 'bun:test'
import { buildReadFilesResultV1 } from '@codebuff/common/tools/results/filesystem'
import type { ToolMessage } from '@codebuff/common/types/messages/codebuff-message'
import { projectModelReadReferences } from '../tools/model-read-references'
import { parseRawToolCall } from '../tools/tool-executor'
import { buildRangeReadItemV1 } from './read-files-edit-state-fixtures'

const path = 'src/defaults.ts'
const issuer = { projectId: '/workspace', runId: 'direct-repair' }
const item = buildRangeReadItemV1({ path, rawContent: 'primary: first\nsecondary: second\n', startLine: 1, endLine: 2, scope: issuer })
const original = item.editAnchor!.readCapability
const message: ToolMessage = {
  role: 'tool', toolName: 'read_files', toolCallId: 'fresh-range', sentAt: 0,
  content: [{ type: 'json', value: buildReadFilesResultV1([item]) }],
}

function refFrom(view: ReturnType<typeof projectModelReadReferences>) {
  const shown = JSON.stringify(view.messages)
  return shown.match(/read:[a-f0-9]{12}/)?.[0]
}

test('the model copies one short read reference, while the native editor validates the original cap.v4', () => {
  const view = projectModelReadReferences([message], issuer)
  const ref = refFrom(view)!
  expect(ref).toMatch(/^read:[a-f0-9]{12}$/)
  expect(view.hasReferences).toBe(true)
  expect(JSON.stringify(view.messages)).not.toContain(original)
  expect(JSON.stringify(message)).toContain(original)
  expect(refFrom(projectModelReadReferences([message], issuer))).toBe(ref)
  const input = { edits: [
    { type: 'str_replace', path, replacements: [{ oldString: 'primary: first', newString: 'primary: changed', basedOnRead: ref }] },
    { type: 'str_replace', path, replacements: [{ oldString: 'secondary: second', newString: ref, basedOnRead: ref }] },
  ] }
  const restored = view.resolve('edit_transaction', input)
  const parsed = parseRawToolCall({ rawToolCall: { toolName: 'edit_transaction', toolCallId: 'two-edits', input: restored } })
  expect(parsed).not.toHaveProperty('error')
  expect(parsed).toMatchObject({ input: { edits: [
    { replacements: [{ basedOnRead: original }] },
    { replacements: [{ basedOnRead: original, newString: ref }] },
  ] } })
  expect(input.edits[0].replacements[0].basedOnRead).toBe(ref)
})

test('foreign, expired, absent, and wrong-file references are not expanded', () => {
  const live = projectModelReadReferences([message], issuer)
  const ref = refFrom(live)!
  const input = { path, readCapability: ref }
  const foreign = projectModelReadReferences([message], { ...issuer, runId: 'different-run' })
  expect(refFrom(foreign)).toBeUndefined()
  expect(JSON.stringify(foreign.messages)).not.toContain(original)
  expect(foreign.resolve('replace_range', input)).toEqual(input)
  expect(projectModelReadReferences([], issuer).resolve('replace_range', input)).toEqual(input)
  expect(live.resolve('replace_range', { ...input, path: 'src/unread.ts' }).readCapability).toBe(ref)
  expect(live.resolve('replace_range', { ...input, readCapability: `${ref}0` }).readCapability).toBe(`${ref}0`)
  expect(live.resolve('external-tool', input)).toEqual(input)
})
