import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { extractImportSites, getFileTokenScores, languageTable, setWasmDir, TAG_QUERY_FILES } from '../../../packages/code-map/src'
import { makeLanguageFixture } from './packed-language-assets-data'
import type { AssetOracle } from './packed-language-assets-data'

const root = resolve(import.meta.dir, '../../..')
const { values } = parseArgs({ options: {
  manifest: { type: 'string' }, 'evidence-dir': { type: 'string' },
  'build-and-pack': { type: 'boolean' }, 'checkout-unavailable': { type: 'boolean' },
} })
assert(values.manifest && values['evidence-dir'] && values['build-and-pack'] && values['checkout-unavailable'],
  'Use --manifest <file> --build-and-pack --checkout-unavailable --evidence-dir <new directory>')
assert.equal(process.platform, 'linux')
assert.equal(process.arch, 'x64')
const out = resolve(values['evidence-dir'])
mkdirSync(out, { mode: 0o700 })
const home = join(out, 'home')
mkdirSync(home, { mode: 0o700 })
const homeTmp = join(out, 'tmp')
mkdirSync(homeTmp, { mode: 0o700 })
const cache = join(homedir(), '.bun', 'install', 'cache')
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
const save = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
const manifest = JSON.parse(readFileSync(values.manifest, 'utf8'))
const node = Bun.which('node')!
const bun = process.execPath
assert.equal(sha(bun), manifest.tools.bun.expectedSha256ByHost['linux-x64'])
assert.equal(sha(node), manifest.tools.node.expectedSha256ByHost['linux-x64'])
const env = { PATH: `${dirname(bun)}:${dirname(node)}:/usr/local/bin:/usr/bin:/bin`, HOME: home, TMPDIR: homeTmp,
  LANG: 'C.UTF-8', TZ: 'UTC', DO_NOT_TRACK: '1', OPENBUFF_TELEMETRY: '0', BUN_OPTIONS: '--no-env-file',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', CARGO_NET_OFFLINE: 'true' }

function run(label: string, argv: string[], cwd = root, extra = {}, seconds = 120) {
  const started = new Date().toISOString()
  const actualArgv = ['/usr/bin/timeout', '--kill-after=4s', `${seconds}s`, ...argv]
  const environment = { ...env, ...extra }
  const child = Bun.spawnSync(actualArgv, {
    cwd, env: environment, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore',
  })
  const stdout = child.stdout.toString(), stderr = child.stderr.toString()
  const log = join(out, label + '.stdout.log'), err = join(out, label + '.stderr.log')
  writeFileSync(log, stdout, { mode: 0o600, flag: 'wx' })
  writeFileSync(err, stderr, { mode: 0o600, flag: 'wx' })
  save(join(out, label + '.invocation.json'), { argv: actualArgv, cwd, environmentKeys: Object.keys(environment).sort(),
    startedAt: started, endedAt: new Date().toISOString(), exitCode: child.exitCode, signal: child.signalCode,
    stdout: { path: relative(out, log), sha256: sha(log) }, stderr: { path: relative(out, err), sha256: sha(err) } })
  console.log(`${label}: exit=${child.exitCode}`)
  assert.equal(child.exitCode, 0, `${label} failed; ${stderr.slice(-2500)}\n${stdout.slice(-1000)}`)
  return stdout
}

// /usr is the consumer host userland; no repository, home, installed workspace
// deps or physical project parent is mounted. The child has no external route.
const mount = ['/usr/bin/bwrap', '--unshare-user', '--unshare-net', '--die-with-parent',
  '--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
  '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--chdir', '/project', '--clearenv',
  '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'HOME', '/tmp', '--setenv', 'XDG_CONFIG_HOME', '/tmp',
  '--setenv', 'LANG', 'C.UTF-8', '--setenv', 'TMPDIR', '/tmp', '--setenv', 'DO_NOT_TRACK', '1',
  '--setenv', 'OPENBUFF_TELEMETRY', '0', '--setenv', 'GIT_CONFIG_GLOBAL', '/dev/null',
  '--setenv', 'GIT_CONFIG_NOSYSTEM', '1', '--setenv', 'GIT_TERMINAL_PROMPT', '0']
const shellGuard = ['/usr/bin/bash', '-ec', 'test ! -e "$1"; shift; exec "$@"', 'b24-no-checkout', root]

run('selected-node-version', [node, '--version'])
run('sdk-build', [bun, 'run', 'build'], join(root, 'sdk'), {}, 260)
run('sdk-pack', [bun, 'pm', 'pack', '--ignore-scripts', '--destination', out], join(root, 'sdk'))
const sdkVersion = JSON.parse(readFileSync(join(root, 'sdk/package.json'), 'utf8')).version
const sdkArchive = `openbuff-sdk-${sdkVersion}.tgz`
const install = join(out, 'install')
mkdirSync(install, { mode: 0o700 })
save(join(install, 'package.json'), { name: 'b24-isolated-consumer', private: true, dependencies: { '@openbuff/sdk': `file:../${sdkArchive}` } })
run('sdk-offline-install', [bun, 'install', '--offline', '--ignore-scripts', '--cache-dir', cache], install)
const modules = join(install, 'node_modules')
const installed = join(modules, '@openbuff/sdk')
const sdkMembers = run('sdk-archive-members', ['/usr/bin/tar', '-tzf', join(out, sdkArchive)]).trim().split('\n')

const variants = languageTable.map(config => config.extensions[0]!)
assert.equal(new Set(variants).size, 15)
const fixture = makeLanguageFixture(join(out, 'matrix'), variants)
const wasms = languageTable.map(config => config.wasmFile).sort()
const queries = [...TAG_QUERY_FILES].sort()
assert.equal(new Set(wasms).size, 15)
assert.equal(queries.length, 14)
const sdkFiles = [...wasms.map(name => `wasm/${name}`), ...queries.map(name=> `tree-sitter-queries/${name}`), 'wasm/tree-sitter.wasm']
for (const file of sdkFiles) assert(sdkMembers.includes(`package/dist/${file}`), `Pack omitted ${file}`)
save(join(out, 'sdk-package-inventory.json'), { archive: sdkArchive, sha256: sha(join(out, sdkArchive)), members: sdkMembers,
  assets: Object.fromEntries(sdkFiles.map(file => {
    const installedSha = sha(join(installed, 'dist', file))
    assert.equal(installedSha, sha(join(root, 'sdk/dist', file)), `Installed bytes differ: ${file}`)
    return [file, installedSha]
  })) })

setWasmDir(join(root, 'sdk/dist/wasm'))
const source = await getFileTokenScores(join(out, 'matrix'), Object.keys(fixture.files))
const observedSource = fixture.rows.map(row => {
  const caller = source.parsed[row.caller]
  const target = source.parsed[row.definition]
  const imports = caller?.imports?.length ? caller.imports : extractImportSites(fixture.files[row.caller]!, row.caller).map(site => site.specifier)
  assert(caller?.identifiers.includes(row.entry) && target?.identifiers.includes(row.callee), `${row.extension} source definitions`)
  assert(caller.calls.includes(row.callee), `${row.extension} source call`)
  assert(imports.some(specifier=>specifier.includes(row.importMarker)), `${row.extension} source import`)
  assert.deepEqual(source.tokenCallers[row.definition]?.[row.callee],[row.caller], `${row.extension} source call edge`)
  return { ...row, identifiers: caller.identifiers, calls: caller.calls, imports, callers: source.tokenCallers[row.definition]![row.callee]! }
})
assert.deepEqual(source.diagnostics, [])
save(join(out, 'source-extraction.json'), { rows: observedSource, coverage: source.coverage })

const sdkProbe = join(import.meta.dir, 'packed-language-assets-probe.cjs')
function sdkRun(mode: 'cjs'|'esm', label: string, project: string, expected: string, packageRoot = installed, override?: string) {
  const stdout = run(`sdk-${mode}-${label}`, [...mount, '--ro-bind', node, '/node', '--ro-bind', modules, '/consumer/node_modules',
    '--ro-bind', packageRoot, '/consumer/node_modules/@openbuff/sdk', '--ro-bind', sdkProbe, '/consumer/probe.cjs',
    '--ro-bind', project, '/project', '--ro-bind', expected, '/probe/expected.json',
    ...(override ? ['--ro-bind',override,'/override', ...(label==='env-override'?['--setenv','CODEBUFF_WASM_DIR','/override']:[])] : []),
    '--', ...shellGuard, '/node', '/consumer/probe.cjs', mode, label, root])
  const proof = stdout.split('\n').find(line=>line.startsWith('B24_RESULT '))
  assert(proof, `Missing actual SDK observation for ${mode}/${label}`)
  save(join(out,`sdk-${mode}-${label}.json`),JSON.parse(proof.slice('B24_RESULT '.length)))
}
const expected = join(out, 'expected.json')
save(expected, fixture.rows)
for (const mode of ['cjs','esm'] as const) sdkRun(mode,'healthy',join(out,'matrix'),expected)

// The pinned C grammar exports __memory_base + 623232; the active data
// segment starts at file offset 168015. Change only its version field.
// The independent runtime check in the probe must load it as WASM, report
// ABI 255, and reject it at Parser.setLanguage (not merely invalid bytes).
const grammar = join(installed,'dist/wasm/tree-sitter-c.wasm')
const incompatible = readFileSync(grammar)
assert.equal(sha(grammar),'056b25072382f72deee2c64ec238ffc4bb8cf42844ef21502c0e70f03a8a0d66')
const abiOffset=791247
assert([14,15].includes(incompatible.readUInt32LE(abiOffset)))
incompatible.writeUInt32LE(255,abiOffset)
const variantsDir = join(out,'negative');mkdirSync(variantsDir,{mode:0o700})
const alternate = join(out,'override');mkdirSync(alternate,{mode:0o700})
const ts = 'tree-sitter-typescript.wasm'
cpSync(join(installed,'dist/wasm',ts),join(alternate,ts))
const tsQuery = 'tree-sitter-queries/tree-sitter-typescript-tags.scm'
const corruptQuery = Buffer.concat([
  readFileSync(join(installed, 'dist', tsQuery)),
  // A valid query with one invalid import pattern must not appear healthy
  // merely because the loader silently drops that pattern.
  Buffer.from('\n(nonexistent_node) @import.specifier\n'),
])
const faultCases = {
  'missing-runtime': {extension:'.ts', asset:'wasm/tree-sitter.wasm', bytes:undefined},
  'missing-grammar': {extension:'.ts', asset:`wasm/${ts}`, bytes:undefined},
  'corrupt-grammar': {extension:'.ts', asset:`wasm/${ts}`, bytes:Buffer.from('Not a WASM module.\n')},
  'wrong-abi': {extension:'.c',asset:'wasm/tree-sitter-c.wasm',bytes:incompatible},
  'missing-query': {extension:'.ts',asset:tsQuery,bytes:undefined},
  'corrupt-query': {extension:'.ts',asset:tsQuery,bytes:corruptQuery},
}
const negativeProjects = new Map<string, { project: string; expected: string; rows: AssetOracle[] }>()
for (const [label, fault] of Object.entries(faultCases)) {
  const dir = join(variantsDir,label);mkdirSync(dir,{mode:0o700})
  const packageRoot = join(dir,'sdk');cpSync(installed,packageRoot,{recursive:true,dereference:true})
  const target = join(packageRoot,'dist',fault.asset)
  if (fault.bytes) writeFileSync(target,fault.bytes); else rmSync(target)
  const project = join(dir,'project')
  const data = makeLanguageFixture(project,[fault.extension])
  const expected = join(dir,'expected.json');save(expected,data.rows)
  negativeProjects.set(label,{project,expected,rows:data.rows})
  for (const mode of ['cjs','esm'] as const) sdkRun(mode,label,project,expected,packageRoot)
  if (label==='missing-grammar') {
    sdkRun('cjs','typed-override',project,expected,packageRoot,alternate)
    sdkRun('esm','env-override',project,expected,packageRoot,alternate)
  }
}

const binary='openbuff-b24-fixture'
const version=JSON.parse(readFileSync(join(root,'cli/package.json'),'utf8')).version
const sidecar=join(root,'rust/target/release/openbuff-intelligence')
assert(existsSync(sidecar),'Build the selected local intelligence companion before the CLI fixture')
run('cli-build',[bun,'--no-env-file','--no-install','run','cli/scripts/build-binary.ts',binary,version],root,
  { OPENBUFF_COMPILER_BIN:bun, OPENBUFF_INTELLIGENCE_BINARY:sidecar },260)
const bin=join(root,'cli/bin')
const releaseList=run('cli-release-file-list',['/usr/bin/bash','cli/scripts/release-tarball-files.sh',bin,binary,'linux-x64','rust-sqlite']).trim().split('\n')
assert.deepEqual(releaseList.filter(name=>name.startsWith('tree-sitter-queries/')).sort(),queries.map(name=>`tree-sitter-queries/${name}`))
for(const file of wasms) assert(releaseList.includes(file),`CLI archive omitted ${file}`)
const lane=readFileSync(join(root,'.github/workflows/cli-release-build.yml'),'utf8')
assert.equal([...lane.matchAll(/bash cli\/scripts\/release-tarball-files\.sh "\$\{TARBALL_ARGS\[@\]\}"/g)].length,2)
assert.equal([...lane.matchAll(/QUERY_COUNT=\$\(tar -tzf /g)].length,2)
const cliArchive=join(out,'openbuff-b24-linux-x64.tar.gz')
run('cli-archive',['/usr/bin/tar','-czf',cliArchive,'-C',bin,...releaseList])
const archiveMembers=run('cli-archive-members',['/usr/bin/tar','-tzf',cliArchive]).trim().split('\n')
assert.deepEqual(archiveMembers,releaseList)
const app=join(out,'installed-cli');mkdirSync(app,{mode:0o700})
run('cli-extract',['/usr/bin/tar','-xzf',cliArchive,'-C',app])
save(join(out,'cli-release-inventory.json'), { archive:relative(out,cliArchive), sha256:sha(cliArchive), members:archiveMembers,
  assets:Object.fromEntries(archiveMembers.map(file=>{const hash=sha(join(app,file));assert.equal(hash,sha(join(bin,file)));return [file,hash]})),
  otherLane:'Windows packaging recipe also uses the shared file list and checks query census; not a Windows runtime assertion.' })
run('cli-installed-help',[...mount,'--ro-bind',app,'/app','--dir','/project','--',...shellGuard,`/app/${binary}`,'--help'])

function addCliAgent(project: string, rows: AssetOracle[], fault?: string) {
  const dir=join(project,'.agents');mkdirSync(dir,{mode:0o700})
  writeFileSync(join(dir,'b24-assets.mjs'),`export default {
  id:'b24-assets', displayName:'B24 owned parser fixture', outputMode:'structured_output',
  model:'fixture/local', toolNames:['query_index','set_output'],
  handleSteps:function* () {
    const rows=${JSON.stringify(rows)};
    const fault=${JSON.stringify(fault ?? null)};
    for (const row of rows) {
      let result;
      for (let attempt=0; attempt<4; attempt++) {
        const output=(yield {toolName:'query_index',input:{query:row.callee,limit:8}}).toolResult;
        result=output?.find(item=>item.type==='json')?.value;
        if(result && result.status && result.status.state!=='building')break;
      }
      if (!result || result.kind!=='query_index_result') throw new Error('Missing index result for '+row.extension);
      if (fault) {
        if (result.status.state !== 'degraded') throw new Error('Invalid assets must degrade the index: '+JSON.stringify(result.status));
        if (!result.status.diagnostics.some(item=>(item.filePath===row.definition || item.filePath==='/project/'+row.definition) && /grammar failed to load|parser or query not found/i.test(item.message)))
          throw new Error('No typed unavailable diagnostic for '+row.definition+': '+JSON.stringify(result.status));
        if (result.results.some(item=>item.symbols?.includes(row.callee))) throw new Error('Unexpected unavailable definition');
        continue;
      }
      if (!result.results.some(item=>item.path===row.definition && item.symbols?.includes(row.callee)))
        throw new Error('Missing definition for '+JSON.stringify(row)+': '+JSON.stringify(result));
      const imp=(yield {toolName:'query_index',input:{query:row.importMarker,limit:8}}).toolResult?.find(item=>item.type==='json')?.value;
      if (!imp?.results.some(item=>item.path===row.caller && item.matchedOn.includes('import')))
        throw new Error('Missing imported metadata for '+JSON.stringify(row)+': '+JSON.stringify(imp));
      const refs=(yield {toolName:'query_index',input:{query:'',mode:'references',from:row.definition,limit:8}}).toolResult?.find(item=>item.type==='json')?.value;
      if (!refs?.results.some(item=>item.path===row.caller && item.relatedFiles?.some(edge=>edge.path===row.definition && edge.via===row.callee && edge.reason.includes('calls a symbol'))))
        throw new Error('Missing call edge for '+JSON.stringify(row)+': '+JSON.stringify(refs));
    }
    yield {toolName:'set_output',input:{b24Checked:rows.length,unavailable:fault}};
  }
};\n`,{mode:0o600,flag:'wx'})
  save(join(project,'provider-config.json'),{autoFileChangeHooks:false,defaultModel:'fixture/local',
    indexing:{enabled:true,semantic:{enabled:false}}, providers:{fixture:{type:'openai-compatible',
      baseURL:'https://127.0.0.1:9/v1', apiKeyEnv:'B24_FIXTURE_KEY',models:['local']}}})
}
function cliRun(label:string, appPath:string, project:string, rows:AssetOracle[], fault?:string, override?:string) {
  addCliAgent(project,rows,fault)
  const output=run(`cli-${label}`,[...mount,'--ro-bind',appPath,'/app','--bind',project,'/project',
    '--dir','/tmp/openbuff-config','--setenv','OPENBUFF_CONFIG_DIR','/tmp/openbuff-config',
    '--setenv','OPENBUFF_PROVIDER_CONFIG','/project/provider-config.json',
    '--setenv','B24_FIXTURE_KEY','b24-owned-synthetic-not-a-secret','--setenv','OPENBUFF_PROCESS_SUPERVISION','0',
    ...(override ? ['--ro-bind', override, '/override', '--setenv', 'CODEBUFF_WASM_DIR', '/override'] : []),
    '--',...shellGuard,`/app/${binary}`,'run','--json','--trust-project-agents','--agent','b24-assets','--timeout','65','-p','Observe parser assets without inference.'],root,{},100)
  const events=output.trim().split('\n').map(line=>JSON.parse(line))
  const finish=events.find(item=>item.type==='finish')
  assert.equal(finish?.runOutcome?.termination,'completed',`CLI ${label}: ${output.slice(-4500)}`)
  const actual=events.filter(item=>item.type==='tool_result' && item.toolName==='query_index')
  assert(actual.length>=rows.length*(fault?1:3),`CLI ${label} must emit actual index tool observations`)
  save(join(out,`cli-${label}.json`),{checked:rows.length,observations:actual.length,unavailable:fault,rows,termination:finish.runOutcome.termination})
}
const cliProject = join(out,'cli-matrix')
const cliFixture = makeLanguageFixture(cliProject,variants)
cliRun('healthy',app,cliProject,cliFixture.rows)
for (const [label,fault] of Object.entries(faultCases)) {
  const alternateApp=join(variantsDir,label,'app');cpSync(app,alternateApp,{recursive:true})
  const target=join(alternateApp,fault.asset.replace(/^wasm\//,''))
  assert(existsSync(target),`Fault injection must select shipped ${fault.asset}`)
  if(fault.bytes)writeFileSync(target,fault.bytes);else rmSync(target)
  const project=join(variantsDir,label,'cli-project')
  const data=makeLanguageFixture(project,[fault.extension])
  cliRun(label,alternateApp,project,data.rows,label)
  if (label === 'missing-grammar') {
    const overrideProject = join(variantsDir,label,'cli-override-project')
    const overrideFixture = makeLanguageFixture(overrideProject,[fault.extension])
    cliRun('env-override',alternateApp,overrideProject,overrideFixture.rows,undefined,alternate)
  }
}
save(join(out,'result.json'),{passed:true,variants:variants.length,source:observedSource.length,cjs:variants.length,esm:variants.length,
  installedCli:variants.length,adverseCases:Object.keys(faultCases),sdkOverrides:['typed','environment'],cliOverrides:['environment'],
  versions:{bun:Bun.version,node:manifest.tools.node.expectedVersion},scope:'Actual local Linux x64, checkout and external network unavailable; no Windows runtime or hosted release claim.'})
