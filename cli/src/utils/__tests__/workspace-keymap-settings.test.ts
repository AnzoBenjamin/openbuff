import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  loadWorkspaceKeymap,
  readWorkspaceKeymapSettings,
  saveReviewedWorkspaceKeymap,
  subscribeWorkspaceKeymap,
} from '../workspace-keymap-settings'

import type { WorkspaceKeymap } from '../workspace-command-keymap'

function withProfile(run: (file: string, root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'openbuff-keymap-'))
  const previous = process.env.OPENBUFF_CONFIG_DIR
  process.env.OPENBUFF_CONFIG_DIR = join(root, 'profile')
  try {
    run(join(root, 'profile', 'settings.json'), root)
  } finally {
    if (previous === undefined) delete process.env.OPENBUFF_CONFIG_DIR
    else process.env.OPENBUFF_CONFIG_DIR = previous
    rmSync(root, { recursive: true, force: true })
  }
}

const contents = (file: string) => readFileSync(file, 'utf8')

test('reads and subscriptions do not create or publish settings before an explicit reviewed save', () =>
  withProfile((file) => {
    const observed: [WorkspaceKeymap, string][] = []
    const stop = subscribeWorkspaceKeymap((keys) => observed.push([keys, contents(file)]))
    try {
      const review = readWorkspaceKeymapSettings()
      expect(review).toMatchObject({ overrides: {}, legacy: {}, bindings: { files: 'f2', dock: 'off' }, issues: [] })
      expect(review.basis?.filename).toBe(file)
      expect(loadWorkspaceKeymap()).toEqual(review.bindings)
      expect(() => saveReviewedWorkspaceKeymap(review, { jobs: 'f2' })).toThrow(/assigned to both/)
      expect(existsSync(dirname(file))).toBe(false)
      expect(observed).toEqual([])

      const saved = saveReviewedWorkspaceKeymap(review, { dock: 'f12 c' })
      expect(saved.overrides).toEqual({ dock: 'f12 c' })
      expect(saved.bindings.dock).toBe('f12 c')
      expect(JSON.parse(contents(file))).toEqual({ workspaceKeymap: { dock: 'f12 c' } })
      expect(observed).toEqual([[saved.bindings, contents(file)]])
      expect(loadWorkspaceKeymap()).toEqual(saved.bindings)
      expect(existsSync(`${file}.lock`)).toBe(false)
      stop()
      saveReviewedWorkspaceKeymap(saved, {})
      expect(observed).toHaveLength(1)
      expect(loadWorkspaceKeymap().dock).toBe('off')
    } finally {
      stop()
    }
  }))

test('a reviewed save patches only the keymap and absence restores a legacy alias', () =>
  withProfile((file) => {
    mkdirSync(dirname(file))
    const original = '{\n  "theme" : "dark",\n  "future": {"amount": 9007199254740993, "workspaceKeymap":"untouched"},\n  "workspaceKeymap": { "workboard": "off" },\n  "workboardShortcut": "f11"\n}\n'
    writeFileSync(file, original)
    const review = readWorkspaceKeymapSettings()
    expect(review.legacy).toEqual({ workboardShortcut: 'f11' })
    expect(review.bindings.workboard).toBe('off')
    expect(contents(file)).toBe(original)

    const saved = saveReviewedWorkspaceKeymap(review, { terminal: 'f12 c' })
    expect(contents(file)).toBe(original.replace('{ "workboard": "off" }', '{"terminal":"f12 c"}'))
    expect(saved.overrides).toEqual({ terminal: 'f12 c' })
    expect(saved.bindings.workboard).toBe('f11')
    expect(saved.bindings.terminal).toBe('f12 c')
  }))

test('manual invalid overrides are diagnosed and may be repaired only on reviewed save', () =>
  withProfile((file) => {
    mkdirSync(dirname(file))
    const raw = '{"workspaceKeymap":{"files":"f6","tty":false,"dock":"f12 ?"},"problemsShortcut":"f11"}'
    writeFileSync(file, raw)
    const review = readWorkspaceKeymapSettings()
    expect(review.issue).toBeUndefined()
    expect(review.basis).toBeDefined()
    expect(review.issues.join(' ')).toMatch(/Files.*tty/)
    expect(review.bindings).toMatchObject({ files: 'f2', dock: 'off', problems: 'f11' })
    expect(loadWorkspaceKeymap()).toEqual(review.bindings)
    expect(contents(file)).toBe(raw)
    const repaired = saveReviewedWorkspaceKeymap(review, { files: 'off', dock: 'f12 ?' })
    expect(repaired.issues).toEqual([])
    expect(repaired.bindings).toMatchObject({ files: 'off', dock: 'f12 ?', problems: 'f11' })

    writeFileSync(file, '{broken')
    const unreadable = readWorkspaceKeymapSettings()
    expect(unreadable.basis).toBeUndefined()
    expect(unreadable.issue).toMatch(/malformed JSON/)
    expect(unreadable.bindings.files).toBe('f2')
    expect(() => saveReviewedWorkspaceKeymap(unreadable, {})).toThrow(/malformed JSON/)
    expect(contents(file)).toBe('{broken')
  }))

test('the basis remains exact across first-file creation, same-byte replacement, and edits', () =>
  withProfile((file, root) => {
    mkdirSync(dirname(file))
    const missing = readWorkspaceKeymapSettings()
    writeFileSync(file, '{"outside":true}')
    expect(() => saveReviewedWorkspaceKeymap(missing, {})).toThrow(/changed on disk/)

    const before = readWorkspaceKeymapSettings()
    renameSync(file, join(root, 'original'))
    writeFileSync(file, '{"outside":true}')
    expect(() => saveReviewedWorkspaceKeymap(before, { dock: 'f12 c' })).toThrow(/changed on disk/)

    const replacement = readWorkspaceKeymapSettings()
    writeFileSync(file, '{"outside":false}')
    expect(() => saveReviewedWorkspaceKeymap(replacement, { dock: 'f12 c' })).toThrow(/changed on disk/)
    expect(contents(file)).toBe('{"outside":false}')
  }))

test.skipIf(process.platform === 'win32')('linked settings are readable but never writable through a review', () =>
  withProfile((file, root) => {
    mkdirSync(dirname(file))
    const before = readWorkspaceKeymapSettings()
    const outside = join(root, 'outside.json')
    const raw = '{"workspaceKeymap":{"dock":"f12 c"}}'
    writeFileSync(outside, raw)
    symlinkSync(outside, file)

    const linked = readWorkspaceKeymapSettings()
    expect(linked.basis).toBeUndefined()
    expect(linked.issue).toMatch(/symbolic link/)
    expect(linked.bindings.dock).toBe('f12 c')
    expect(() => saveReviewedWorkspaceKeymap(linked, {})).toThrow()
    expect(() => saveReviewedWorkspaceKeymap(before, {})).toThrow()
    expect(contents(outside)).toBe(raw)
  }))

test('profile switches refuse old snapshots and notify only subscriptions in the saved profile', () =>
  withProfile((file, root) => {
    const other = join(root, 'other-profile')
    const review = readWorkspaceKeymapSettings()
    const first: string[] = []
    const second: string[] = []
    const stopFirst = subscribeWorkspaceKeymap(({ dock }) => first.push(dock))
    process.env.OPENBUFF_CONFIG_DIR = other
    const stopSecond = subscribeWorkspaceKeymap(({ dock }) => second.push(dock))
    try {
      expect(() => saveReviewedWorkspaceKeymap(review, { dock: 'f12 c' })).toThrow(/profile changed/)
      expect(existsSync(other)).toBe(false)
      saveReviewedWorkspaceKeymap(readWorkspaceKeymapSettings(), { dock: 'f12 b' })
      expect(first).toEqual([])
      expect(second).toEqual(['f12 b'])
      expect(existsSync(file)).toBe(false)

      process.env.OPENBUFF_CONFIG_DIR = dirname(file)
      saveReviewedWorkspaceKeymap(review, { dock: 'f12 a' })
      expect(first).toEqual(['f12 a'])
      expect(second).toEqual(['f12 b'])
      expect(loadWorkspaceKeymap().dock).toBe('f12 a')
      expect(JSON.parse(contents(join(other, 'settings.json'))).workspaceKeymap).toEqual({ dock: 'f12 b' })
    } finally {
      stopFirst()
      stopSecond()
    }
  }))
