import { describe, expect, test } from 'bun:test'

import {
  decodeCompilerGuidedDiagnostics,
  runGhcTypedHoleCheck,
} from '../compiler-guided-adapters'

const HASKELL_WITH_HOLE = `module HoleDemo where

doubleList :: [Int] -> [Int]
doubleList xs = _ (* (2 :: Int)) xs
`

const HASKELL_WRONG_FIT = `module HoleDemo where

doubleList :: [Int] -> [Int]
doubleList xs = filter (* 2) xs
`

const HASKELL_VALID_FIT = `module HoleDemo where

doubleList :: [Int] -> [Int]
doubleList xs = map (* 2) xs
`

describe('TV-09 compiler-guided repair adapters (real GHC + Swift6/Roslyn/OCaml/Elm/Gleam)', () => {
  test('real GHC discovers typed hole & valid hole fits (map), rejects wrong candidate, and passes verified repair with deferred errors disabled', () => {
    const holeRun = runGhcTypedHoleCheck({
      moduleName: 'HoleDemo',
      sourceCode: HASKELL_WITH_HOLE,
    })

    expect(holeRun.deferredTypeErrorsDisabled).toBe(true)
    expect(holeRun.result.outcome).toBe('fail')
    expect(holeRun.holes.length).toBeGreaterThanOrEqual(1)
    expect(holeRun.holes[0]?.holeName).toBe('_')
    expect(holeRun.holes[0]?.candidates).toContain('map')

    // Competing wrong expression fails typecheck
    const wrongRun = runGhcTypedHoleCheck({
      moduleName: 'HoleDemo',
      sourceCode: HASKELL_WRONG_FIT,
    })
    expect(wrongRun.result.outcome).toBe('fail')

    // Winning fit passes cleanly with -fno-defer-type-errors
    const winRun = runGhcTypedHoleCheck({
      moduleName: 'HoleDemo',
      sourceCode: HASKELL_VALID_FIT,
    })
    expect(winRun.result.outcome).toBe('pass')
    expect(winRun.holes).toHaveLength(0)
  }, 30_000)

  test('missing GHC binary reports unavailable', () => {
    const out = runGhcTypedHoleCheck({
      moduleName: 'HoleDemo',
      sourceCode: HASKELL_VALID_FIT,
      ghcExecutable: '/nonexistent/ghc-missing',
    })
    expect(out.result.outcome).toBe('unavailable')
  })

  test('Swift 6 Sendable, Roslyn C#, and OCaml/Elm/Gleam strict exhaustiveness decoders enforce hard failure on uncovered patterns & truncation -> inconclusive', () => {
    const swiftFail = decodeCompilerGuidedDiagnostics({
      language: 'swift6-sendable',
      planId: 'p-swift',
      projectRoot: '/repo',
      scope: 'Sources/App/Worker.swift',
      stdout: '',
      stderr: "Sources/App/Worker.swift:14:9: error: capture of 'box' with non-sendable type 'MutableBox' in a `@Sendable` closure\n",
      exitCode: 1,
      toolchainVersion: 'swift 6.0',
    })
    expect(swiftFail.result.outcome).toBe('fail')

    const roslynFail = decodeCompilerGuidedDiagnostics({
      language: 'csharp-roslyn',
      planId: 'p-cs',
      projectRoot: '/repo',
      scope: 'src/Orders.cs',
      stdout: 'src/Orders.cs(22,13): error CS0103: The name \'OldName\' does not exist in the current context\n',
      stderr: '',
      exitCode: 1,
      toolchainVersion: 'dotnet 8.0',
    })
    expect(roslynFail.result.outcome).toBe('fail')
    if (roslynFail.result.payload.kind === 'diagnostics') {
      expect(roslynFail.result.payload.items[0]?.code).toBe('CS0103')
    }

    // OCaml warning 8 treated as failure under strict exhaustiveness even if exitCode=0
    const ocamlUncovered = decodeCompilerGuidedDiagnostics({
      language: 'ocaml-exhaustiveness',
      planId: 'p-ocaml',
      projectRoot: '/repo',
      scope: 'lib/eval.ml',
      stdout: '',
      stderr: 'Warning 8 [partial-match]: this pattern-matching is not exhaustive.\nHere is an example of a case that is not matched: Cancelled\n',
      exitCode: 0,
      toolchainVersion: 'ocaml 5.2',
      strictExhaustiveness: true,
    })
    expect(ocamlUncovered.result.outcome).toBe('fail')
    expect(ocamlUncovered.uncoveredPatterns).toContain('Cancelled')

    const truncated = decodeCompilerGuidedDiagnostics({
      language: 'gleam-exhaustiveness',
      planId: 'p-gleam',
      projectRoot: '/repo',
      scope: 'src/router.gleam',
      stdout: 'OPENBUFF_TRUNCATED',
      stderr: '',
      exitCode: 0,
      toolchainVersion: 'gleam 1.5',
    })
    expect(truncated.result.outcome).toBe('inconclusive')
  })
})
