import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type AssetFixture = Record<string, string>
export type AssetOracle = {
  extension: string
  caller: string
  definition: string
  entry: string
  callee: string
  importMarker: string
}

// A parser fixture, not executable application code. External import markers
// need not resolve; the independently named same-family definition supplies
// the expected call edge without borrowing evidence from other grammars.
const sources: AssetFixture = {
  '.ts': `import { callee_b24 } from './fixturedep'\nexport function b24_definition(): number { return callee_b24() }\n`,
  '.tsx': `import { callee_b24 } from './fixturedep'\nexport function b24_definition() { return <span>{callee_b24()}</span> }\n`,
  '.js': `import { callee_b24 } from './fixturedep'\nexport function b24_definition() { return callee_b24() }\n`,
  '.py': `from fixturedep import callee_b24\ndef b24_definition():\n    return callee_b24()\n`,
  '.java': `import fixturedep.Helper;\nclass Fixture { static int b24_definition() { return callee_b24(); } }\n`,
  '.cs': `using Fixturedep;\nclass Fixture { static int b24_definition() { return callee_b24(); } }\n`,
  '.c': `#include "fixturedep.h"\nint b24_definition(void) { return callee_b24(); }\n`,
  '.cc': `#include "fixturedep.hpp"\nint b24_definition() { return callee_b24(); }\n`,
  '.rs': `use crate::fixturedep::callee_b24;\npub fn b24_definition() -> i32 { callee_b24() }\n`,
  '.rb': `require_relative 'fixturedep'\ndef b24_definition\n  callee_b24()\nend\n`,
  '.go': `package b24\nimport "example.invalid/fixturedep"\nfunc b24_definition() int { return callee_b24() }\n`,
  '.php': `<?php\nuse Fixturedep\\Helper;\nfunction b24_definition() { return callee_b24(); }\n`,
  '.swift': `import Fixturedep\nfunc b24_definition() -> Int { return callee_b24() }\n`,
  '.kt': `import fixturedep.callee_b24\nfun b24_definition(): Int { return callee_b24() }\n`,
  '.gd': `extends Node\nconst Dep = preload("res://fixturedep.gd")\nfunc b24_definition():\n    return callee_b24()\n`,
}

export function makeLanguageFixture(root: string, extensions = Object.keys(sources)) {
  const files: AssetFixture = {}
  const rows: AssetOracle[] = []
  mkdirSync(root, { mode: 0o700 })
  for (const extension of extensions) {
    const family = extension.slice(1)
    const caller = `caller${extension}`
    const definition = `definition${extension}`
    const entry = `caller_b24_${family}`
    const callee = `callee_b24_${family}`
    const importMarker = `b24fixturedep${family}`
    const original = sources[extension]
    if (!original) throw new Error(`No fixture for ${extension}`)
    const source = original.replace(/fixturedep/gi, importMarker)
    files[caller] = source.replaceAll('callee_b24', callee).replaceAll('b24_definition', entry)
    files[definition] = source.replaceAll('callee_b24', `unused_b24_${family}`).replaceAll('b24_definition', callee)
    rows.push({ extension, caller, definition, entry, callee, importMarker })
  }
  for (const [name, contents] of Object.entries(files))
    writeFileSync(join(root, name), contents, { flag: 'wx', mode: 0o600 })
  return { files, rows }
}
