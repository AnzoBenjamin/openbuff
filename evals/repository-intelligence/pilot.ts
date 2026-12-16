// Small paired live preflight. Never accepted as release evidence. Only the
// generated sources and the corresponding synthetic preference leave the host.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openBunSQLiteMemoryRepository } from '../../cli/src/services/memory-v2/bun-sqlite-memory-repository'
import { ProjectIdSchema } from '../../common/src/types/memory-v2'
import { openRepositoryIntelligenceV2Client } from '../../packages/indexer/src/repository-service-client'
import { loadProviderConfigSync, resolveConfiguredProviderModel } from '../../sdk/src/provider-config'
import { RepositoryIntelligenceService } from '../../sdk/src/services/repository-intelligence'
import { createNodeFileSystem } from '../../sdk/src/tools/node-filesystem'

const tasks = [
  ['canShip', 'The order qualifies when its value equals or exceeds the threshold.', '>='],
  ['isExpired', 'The token remains valid at the expiry instant. Later instants are expired.', '>'],
  ['underBudget', 'Budget exhaustion starts at the limit itself.', '<'],
  ['acceptWeight', 'Accept parcels weighing exactly the limit and lighter parcels.', '<='],
] as const

// No model-provided code is executed. A parser admits only a comparison
// operator, then the host checks the edited expression on boundary inputs.
const compare = {
  '<': (a:number,b:number)=>a<b, '<=':(a:number,b:number)=>a<=b,
  '>': (a:number,b:number)=>a>b, '>=':(a:number,b:number)=>a>=b,
}
export function passesBoundaryChecks(answer:string, expected:keyof typeof compare) {
  const actual = answer.trim()
  if (!Object.hasOwn(compare,actual)) return false
  return [-1,0,1].every(offset => compare[actual as keyof typeof compare](42+offset,42) === compare[expected](42+offset,42))
}

function readArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : undefined
}

async function runPilot(){
  if(!process.argv.includes('--opt-in')) throw new Error('Live pilot requires --opt-in')
  const provider = readArg('--provider')
  const model = readArg('--model')
  const configDir = readArg('--config-dir')
  const out = readArg('--out-dir')
  if (!provider || !model || !out) {
    throw new Error('Live pilot requires --provider <id> --model <id> --out-dir <path>')
  }
  const route = resolveConfiguredProviderModel({
    model,
    target: { provider, model },
    loadedConfig: loadProviderConfigSync({ cwd: configDir ?? process.cwd() }),
  })
  if (!route?.apiKey || route.provider.type !== 'openai-compatible') {
    throw new Error(`Expected configured openai-compatible route for ${provider}/${model}`)
  }
  const binary = path.resolve(import.meta.dir, '../../rust/target/release/openbuff-intelligence')
  if (!fs.existsSync(binary)) throw new Error('Build the release intelligence host first')
  fs.mkdirSync(out, { mode: 0o700, recursive: true })
  const rows:{task:string;memory:boolean;passed:boolean;tokens:number;latencyMs:number}[]=[]
  for(const [i,[name,rule,expected]] of tasks.entries()){
    for(const memory of i%2?[true,false]:[false,true]){
      const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ob-pilot-')))
      const root=path.join(tmp,'source')
      fs.mkdirSync(root)
      const sources=new Map(tasks.map(([id])=>[id+'.ts', 'export function '+id+'(value: number, limit: number) { return value /* MISSING */ limit }']))
      for(const [file,source] of sources) fs.writeFileSync(path.join(root,file),source)
      const client=await openRepositoryIntelligenceV2Client({directory:path.join(tmp,'db'),executable:binary,canonicalRoot:root,repositoryId:'pilot',worktreeId:'pilot'})
      try{
        const sync=await client.reconcile()
        if(!sync.committed) throw new Error('Pilot source publication failed')
        const result=await client.query({query:name,limit:1})
        const file=(result.results as {path:string}[])[0]?.path
        if(!file || file!==name+'.ts') throw new Error('Pilot failed to retrieve the target')
        let preferences:string[]=[]
        if(memory){
          const projectId=ProjectIdSchema.parse('project:pilot')
          const repositoryRoot=path.join(tmp,'project')
          fs.mkdirSync(repositoryRoot)
          const previous=await openBunSQLiteMemoryRepository({repositoryRoot})
          if(previous.status!=='ok') throw new Error('Cannot initialize pilot memory')
          const date=new Date().toISOString()
          try{
            await previous.repository.upsertPreference({schemaVersion:1,preferenceId:'pref:policy',scope:'project',projectId,author:'operator',key:name,value:rule,createdAt:date,updatedAt:date,repoPaths:[],sourceEvidenceIds:[]})
          }finally{await previous.repository.close()}
          const reopened=await openBunSQLiteMemoryRepository({repositoryRoot})
          if(reopened.status!=='ok') throw new Error('Cannot reopen pilot memory')
          try{
            const service=new RepositoryIntelligenceService({cwd:repositoryRoot,fs:createNodeFileSystem(),memory:{projectId,capture:'safe',authority:'sqlite-v2-opt-in',repository:reopened.repository}})
            const packet=await service.prepare({actor:{agentId:'base2',runId:'pilot',rootRunId:'pilot'},userInputId:'turn',agentType:'base2',query:name})
            preferences=packet.bands?.user??[]
            if(preferences.length!==1 || !preferences[0]?.endsWith(rule)) throw new Error('Preference recall failed')
          }finally{await reopened.repository.close()}
        }
        const prompt=['Complete the TypeScript function. Replace /* MISSING */ with one of <, <=, >, >=. Reply only with that operator.',sources.get(file),...preferences].join('\n')
        const start=performance.now()
        const response=await fetch(route.provider.baseURL.replace(/\/$/,'')+'/chat/completions',{method:'POST',redirect:'error',signal:AbortSignal.timeout(60000),headers:{Authorization:'Bearer '+route.apiKey,'Content-Type':'application/json'},body:JSON.stringify({model,messages:[{role:'user',content:prompt}],max_tokens:1024,temperature:0,stream:false})})
        if(!response.ok) throw new Error('Pilot provider returned HTTP '+response.status)
        const data=await response.json() as {choices?:{message?:{content?:string}}[],usage?:{total_tokens:number}}
        const answer=data.choices?.[0]?.message?.content
        if(typeof answer!=='string'||!answer.trim()||!data.usage?.total_tokens) throw new Error('Missing model answer or usage')
        const row={task:name,memory,passed:passesBoundaryChecks(answer,expected),tokens:data.usage.total_tokens,latencyMs:Math.round(performance.now()-start)}
        rows.push(row)
        console.log(row)
        fs.writeFileSync(path.join(out,'pilot.json'),JSON.stringify({model,kind:'pilot',releaseEvidence:false,rows},null,2),{mode:0o600})
      }finally{
        await client.shutdown().catch(()=>{})
        await client.close()
        fs.rmSync(tmp,{recursive:true,force:true})
      }
    }
  }
  console.log('Live pilot complete',out)
}
if(import.meta.main) await runPilot()
