import { readFileSync } from 'node:fs'

import { describe, expect, test } from 'bun:test'

import {
  buildRepairEditorPrompt,
  collectStructuredValidationFailures,
  parseValidationFailures,
  resolveValidationDiagnosticSource,
  type ParsedValidationFailure,
  type StructuredValidationHookFailure,
} from '../base2/gate-repair'
import { extractInlineFunctionSource } from './helpers/extract-inline-function-source'

type GateRepairHelpers = {
  parseValidationFailures: (failures: string[]) => ParsedValidationFailure[]
  buildRepairEditorPrompt: (
    parsed: ParsedValidationFailure[],
    pendingFiles: string[],
  ) => string
  resolveValidationDiagnosticSource: typeof resolveValidationDiagnosticSource
  collectStructuredValidationFailures: typeof collectStructuredValidationFailures
}

type InlineHelperFactory = () => GateRepairHelpers

const INLINE_HELPER_NAMES = [
  'normalizeGateFilePath',
  'hashGateSnapshotDetails',
  'isAttestableSnapshotFingerprint',
  'validDiagnosticPosition',
  'validDiagnosticRange',
  'boundedDiagnosticText',
  'validDiagnosticRootIdentity',
  'validDiagnosticPathProvenance',
  'resolveValidationDiagnosticSource',
  'structuredFindingId',
  'collectStructuredValidationFailures',
  'parseValidationFailures',
  'buildRepairEditorPrompt',
]

function loadInlineGateRepairHelpers(): GateRepairHelpers {
  const base2Source = readFileSync(
    new URL('../base2/base2.ts', import.meta.url),
    'utf8',
  )
  const transpiler = new Bun.Transpiler({ loader: 'ts' })
  const base2JavaScript = transpiler.transformSync(base2Source)
  const helperSource = INLINE_HELPER_NAMES.map((functionName) =>
    extractInlineFunctionSource(base2JavaScript, functionName),
  ).join('\n\n')
  const buildHelpers = new Function(
    `"use strict";\n${helperSource}\nreturn { parseValidationFailures, buildRepairEditorPrompt, resolveValidationDiagnosticSource, collectStructuredValidationFailures }`,
  ) as InlineHelperFactory

  return buildHelpers()
}

describe('gate-repair helpers — inline copies match canonical exports', () => {
  test('exported helpers match inline base2 mirror behavior on real stderr samples', () => {
    const inlineHelpers = loadInlineGateRepairHelpers()

    // Realistic failure strings as produced by collectHookFailures in base2.ts:
    // "- {hookName} failed (exit {code}):\n{stdout+stderr}"
    const failureInputs: string[][] = [
      // tsc with multiple errors in one hook output
      [
        "- tsc failed (exit 1):\nsrc/foo.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.\nsrc/foo.ts(28,10): error TS2304: Cannot find name 'bar'.",
      ],
      // eslint with rule codes
      [
        "- eslint failed (exit 1):\nsrc/bar.ts:10:5: no-unused-vars is defined but never used [eslint/no-unused-vars]\nsrc/bar.ts:20:3: unexpected token '{' [eslint/parse-error]",
      ],
      // generic gcc-style: file:line: message (no column)
      [
        "- gcc failed (exit 2):\nsrc/main.c:42: error: expected ';' before '}' token",
      ],
      // mixed: tsc error + a non-parseable raw line
      [
        "- tsc failed (exit 1):\nsrc/a.ts(5,1): error TS1005: '{' expected.\nsome random non-diagnostic line that has no file:line pattern",
      ],
      // empty / malformed
      [''],
      [],
      // unparseable only — no prefix, no file:line
      ['a totally unstructured error message with no location'],
      // duplicate locations within one failure body — should dedupe
      [
        '- tsc failed (exit 1):\nsrc/dup.ts(1,1): error TS2322: x\nsrc/dup.ts(1,1): error TS2322: x',
      ],
    ]

    for (const failures of failureInputs) {
      expect(inlineHelpers.parseValidationFailures(failures)).toEqual(
        parseValidationFailures(failures),
      )
    }

    // buildRepairEditorPrompt parity — exercise grouped, ungrouped, empty, and
    // pending-files-present shapes.
    const parsedInputs: ParsedValidationFailure[][] = [
      [],
      [
        {
          file: 'src/a.ts',
          line: 10,
          column: 5,
          message: 'error TS1',
          source: 'tsc',
        },
      ],
      [
        {
          file: 'src/a.ts',
          line: 10,
          column: 5,
          message: 'error TS1',
          source: 'tsc',
        },
        {
          file: 'src/a.ts',
          line: 25,
          column: 1,
          message: 'error TS2',
          source: 'tsc',
        },
        {
          file: 'src/b.ts',
          line: 3,
          message: 'eslint issue',
          source: 'eslint',
        },
        { file: '', message: 'unparseable raw output', source: 'unknown' },
      ],
      [{ file: '', message: 'only unparseable', source: 'gcc' }],
    ]
    const pendingFilesCases: string[][] = [
      [],
      ['src/a.ts'],
      ['src/a.ts', 'src/b.ts'],
    ]

    for (const parsed of parsedInputs) {
      for (const pendingFiles of pendingFilesCases) {
        expect(
          inlineHelpers.buildRepairEditorPrompt(parsed, pendingFiles),
        ).toBe(buildRepairEditorPrompt(parsed, pendingFiles))
      }
    }
  })
})

describe('structured validation diagnostics', () => {
  const sourceVersion = `sha256:${'a'.repeat(64)}:32`
  const provenance = { version: 1 as const, basis: 'absolute-project' as const, sourceRoot: '', rootIdentity: { dev: '1', ino: '2' } }
  const diagnostic = (message = 'mismatched types') => ({
    file: 'crates/nested/src/lib.rs',
    pathProvenance: provenance,
    range: {
      start: { line: 7, column: 5 },
      end: { line: 7, column: 8 },
    },
    severity: 'error',
    code: 'E0308',
    message,
    command: 'cargo check',
    source: 'cargo',
  })
  const hook = (
    diagnostics: unknown,
    validationRoot: unknown = 'crates/nested',
  ): StructuredValidationHookFailure => ({
    hookName: 'cargo-check',
    command: 'cargo check',
    hasStructuredDiagnostics: true,
    diagnostics,
    validationRoot,
    validationRootIdentity: { dev: '1', ino: '3' },
    failureText: '- cargo-check failed (exit 101):\nclipped raw output',
  })

  test('nested paths and duplicate IDs match the serialized helpers exactly', () => {
    const inlineHelpers = loadInlineGateRepairHelpers()
    const cases: StructuredValidationHookFailure[][] = [
      [hook([diagnostic(), diagnostic()])],
      [hook('malformed'), hook([null]), hook([{ ...diagnostic(), severity: 'warning' }])],
      [hook([diagnostic('first'), diagnostic('conflicting')])],
      [hook([diagnostic()], '../outside'), hook([{ ...diagnostic(), file: '../src/lib.rs' }])],
    ]
    for (const hooks of cases) {
      const run = (helpers: GateRepairHelpers) => helpers.collectStructuredValidationFailures(
        hooks,
        (file, validationRoot, pathProvenance, validationRootIdentity) => helpers.resolveValidationDiagnosticSource({
          file,
          validationRoot,
          validationRootIdentity,
          pathProvenance,
          observeSourceVersion: () => sourceVersion,
        }),
      )
      const canonical = run({
        ...({
          resolveValidationDiagnosticSource,
          collectStructuredValidationFailures,
        } as GateRepairHelpers),
      })
      expect(run(inlineHelpers)).toEqual(canonical)
    }

    const resolved = collectStructuredValidationFailures(
      [hook([diagnostic(), diagnostic()])],
      (file, validationRoot, pathProvenance, validationRootIdentity) => resolveValidationDiagnosticSource({
        file,
        validationRoot,
        validationRootIdentity,
        pathProvenance,
        observeSourceVersion: () => sourceVersion,
      }),
    )
    expect(resolved.legacyFailures).toEqual([])
    expect(resolved.blockers).toEqual([])
    expect(resolved.findings).toHaveLength(1)
    expect(resolved.findings[0]).toMatchObject({
      id: expect.stringMatching(/^VF-[a-f0-9]{16}$/),
      file: 'crates/nested/src/lib.rs',
      validationRoot: 'crates/nested',
      code: 'E0308',
      sourceVersion,
      diagnosticSource: 'cargo',
    })
  })

  test('root identity participates in stable finding IDs while project-root hooks remain compatible', () => {
    for (const helpers of [{ resolveValidationDiagnosticSource, collectStructuredValidationFailures }, loadInlineGateRepairHelpers()]) {
      const collect = (row: StructuredValidationHookFailure) => helpers.collectStructuredValidationFailures(
        [row],
        (file, validationRoot, pathProvenance, validationRootIdentity) => helpers.resolveValidationDiagnosticSource({
          file, validationRoot, pathProvenance, validationRootIdentity, observeSourceVersion: () => sourceVersion,
        }),
      ).findings
      const original = collect(hook([diagnostic()]))[0]
      expect(original.validationRootIdentity).toEqual({ dev: '1', ino: '3' })
      expect(collect({ ...hook([diagnostic()]), validationRootIdentity: { dev: '1', ino: '4' } })[0].id).not.toBe(original.id)
      expect(collect({ ...hook([diagnostic()]), validationRoot: undefined, validationRootIdentity: undefined })).toHaveLength(1)
    }
  })

  test('host Cargo provenance remains project-relative and preserves canonical/serialized parity', () => {
    for (const helpers of [{ resolveValidationDiagnosticSource, collectStructuredValidationFailures }, loadInlineGateRepairHelpers()]) {
      const row = hook([{ ...diagnostic(), pathProvenance: { ...provenance, basis: 'host-cargo-json' } }])
      const result = helpers.collectStructuredValidationFailures([row],
        (file, validationRoot, pathProvenance, validationRootIdentity) => helpers.resolveValidationDiagnosticSource({
          file, validationRoot, pathProvenance, validationRootIdentity, observeSourceVersion: () => sourceVersion,
        }))
      expect(result.findings).toHaveLength(1)
      expect(result.findings[0].pathProvenance.basis).toBe('host-cargo-json')
      expect(result.findings[0].file).toBe('crates/nested/src/lib.rs')
      expect(result.blockers).toEqual([])
    }
  })

  test('missing and malformed nested identities fail closed in canonical and serialized helpers', () => {
    for (const helpers of [{ resolveValidationDiagnosticSource, collectStructuredValidationFailures }, loadInlineGateRepairHelpers()]) {
      for (const identity of [undefined, null, [], {}, { dev: 1, ino: '3' }, { dev: '1', ino: '../3' }]) {
        const result = helpers.collectStructuredValidationFailures(
          [{ ...hook([diagnostic()]), validationRootIdentity: identity }],
          (file, validationRoot, pathProvenance, validationRootIdentity) => helpers.resolveValidationDiagnosticSource({
            file, validationRoot, pathProvenance, validationRootIdentity, observeSourceVersion: () => sourceVersion,
          }),
        )
        expect(result.findings).toEqual([])
        expect(result.legacyFailures).toEqual([])
        expect(result.blockers.length).toBeGreaterThan(0)
        expect(helpers.resolveValidationDiagnosticSource({
          file: diagnostic().file, validationRoot: 'crates/nested', pathProvenance: provenance,
          validationRootIdentity: identity, observeSourceVersion: () => sourceVersion,
        })).toBeUndefined()
      }
    }
  })

  test('rejects unsafe origins and unavailable source versions', () => {
    const cases: Array<{ file: unknown; validationRoot?: unknown; marker?: string }> = [
      { file: 'src/lib.rs', validationRoot: '../outside' },
      { file: '../src/lib.rs', validationRoot: 'crates/nested' },
      { file: '/repository/src/lib.rs', validationRoot: 'crates/nested' },
      { file: 'file:///repository/src/lib.rs' },
      { file: 'src//lib.rs', validationRoot: 'crates/nested' },
      { file: 'src/lib.rs', validationRoot: 'crates/nested', marker: 'unreadable:changed' },
    ]
    for (const item of cases) {
      expect(resolveValidationDiagnosticSource({
        file: item.file,
        validationRoot: item.validationRoot,
        validationRootIdentity: { dev: '1', ino: '3' },
        pathProvenance: provenance,
        observeSourceVersion: () => item.marker ?? sourceVersion,
      })).toBeUndefined()
    }
    expect(resolveValidationDiagnosticSource({
      file: 'crates/nested/src/lib.rs',
      validationRoot: 'crates/nested',
      validationRootIdentity: { dev: '1', ino: '3' },
      pathProvenance: provenance,
      observeSourceVersion: () => sourceVersion,
    })).toEqual({
      file: 'crates/nested/src/lib.rs',
      validationRoot: 'crates/nested',
      pathProvenance: provenance,
      sourceVersion,
    })
  })
})

describe('extractInlineFunctionSource — regex literals in early walks', () => {
  test('does not mis-slice a function with a regex default param', () => {
    const source = [
      'function target(a = /}/, b = 2) {',
      '  return a.test("x")',
      '}',
      'function other() {}',
    ].join('\n')
    const sliced = extractInlineFunctionSource(source, 'target')
    // The `}` inside the regex default must not terminate the param-list walk,
    // and `other`'s body must not be swallowed into the slice.
    expect(sliced).toBe(
      'function target(a = /}/, b = 2) {\n  return a.test("x")\n}',
    )
    expect(sliced).not.toContain('other')
  })

  test('does not mis-slice a function with a regex in a return-type annotation', () => {
    const source = [
      'function target(a: string): { pattern: /}/; name: string } {',
      '  return { pattern: /}/, name: a }',
      '}',
    ].join('\n')
    const sliced = extractInlineFunctionSource(source, 'target')
    // The annotation's `{` must be consumed as the return type, and the `}`
    // inside its regex must not be mistaken for the annotation's closing brace,
    // so the real function body is still located.
    expect(sliced).toContain('function target(a: string)')
    expect(sliced).toContain('pattern: /}/;')
    expect(sliced).toContain('return { pattern: /}/, name: a }')
    expect(sliced.endsWith('}')).toBe(true)
  })
})
