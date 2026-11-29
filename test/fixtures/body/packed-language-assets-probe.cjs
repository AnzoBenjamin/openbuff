// Executed in a mount namespace with an installed tarball, never the checkout.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

async function main() {
  const [mode, scenario, checkout] = process.argv.slice(2)
  assert(!fs.existsSync(checkout), 'The checkout must be absent from the consumer namespace')
  assert.equal(process.env.OPENBUFF_SDK_WORKDIR, undefined)
  assert.equal(process.env.OPENBUFF_SDK_ENTRY, undefined)
  if (scenario !== 'env-override') assert.equal(process.env.CODEBUFF_WASM_DIR, undefined)
  const entry = `/consumer/node_modules/@openbuff/sdk/dist/index.${mode === 'cjs' ? 'cjs' : 'mjs'}`
  assert(fs.existsSync(entry))
  const rows = JSON.parse(fs.readFileSync('/probe/expected.json', 'utf8'))
  const files = rows.flatMap(row => [row.caller, row.definition])
  // Complete the independent ABI check before the SDK starts its own
  // asynchronous tree-sitter initialization in this process.
  if (scenario === 'wrong-abi') {
    const { Language, Parser } = require('web-tree-sitter')
    const wasm = path.join(path.dirname(require.resolve('web-tree-sitter')), 'tree-sitter.wasm')
    await Parser.init({ locateFile: () => wasm })
    const bad = await Language.load('/consumer/node_modules/@openbuff/sdk/dist/wasm/tree-sitter-c.wasm')
    assert.equal(bad.abiVersion, 255, 'The negative grammar must load as WebAssembly and expose the patched ABI')
    const parser = new Parser()
    try { assert.throws(() => parser.setLanguage(bad), /incompatible language version 255/i) }
    finally { parser.delete() }
  }
  const sdk = mode === 'cjs' ? require('@openbuff/sdk') : await import('@openbuff/sdk')
  if (scenario === 'typed-override') sdk.setWasmDir('/override')
  const result = await sdk.getFileTokenScores('/project', files)
  if (scenario === 'healthy' || scenario.endsWith('override')) {
    const observed = rows.map(row => {
      const caller = result.parsed[row.caller]
      const definition = result.parsed[row.definition]
      const text = fs.readFileSync(`/project/${row.caller}`, 'utf8')
      const imports = caller?.imports?.length ? caller.imports : sdk.extractImportSites(text, row.caller).map(site => site.specifier)
      const callers = result.tokenCallers[row.definition]?.[row.callee] ?? []
      return { ...row, identifiers: caller?.identifiers, targets: definition?.identifiers,
        calls: caller?.calls, imports, callers }
    })
    console.log('B24_RESULT '+JSON.stringify({ mode, scenario, entry, runtime: process.version,
      noCheckout: true, rows: observed, coverage: result.coverage, diagnostics: result.diagnostics }))
    for (const row of observed) {
      assert(row.identifiers?.includes(row.entry), `${row.extension} caller definition`)
      assert(row.targets?.includes(row.callee), `${row.extension} target definition`)
      assert(row.calls?.includes(row.callee), `${row.extension} direct call`)
      assert(row.imports.some(specifier=>specifier.includes(row.importMarker)), `${row.extension} import`)
      assert.deepEqual(row.callers, [row.caller], `${row.extension} exact same-family caller`)
    }
    assert.equal(result.coverage.parsedFiles, files.length)
    assert.deepEqual(result.diagnostics, [])
  } else {
    console.log('B24_RESULT '+JSON.stringify({ mode, scenario, entry, runtime: process.version,
      noCheckout: true, coverage: result.coverage, diagnostics: result.diagnostics,
      wrongAbi: scenario === 'wrong-abi' ? 255 : undefined }))
    assert.equal(result.coverage.parsedFiles, 0)
    assert.equal(result.coverage.skippedFiles, files.length)
    assert.equal(result.coverage.truncated, true)
    assert.deepEqual(Object.keys(result.tokenScores), [])
    for (const file of files) {
      const diagnostic = result.diagnostics.find(item => path.resolve('/project', item.filePath) === `/project/${file}`)
      assert(diagnostic, `No unavailable diagnostic for ${file}`)
      assert.match(diagnostic.message, scenario.includes('query') ? /parser or query not found/i : /grammar failed to load/i)
    }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
