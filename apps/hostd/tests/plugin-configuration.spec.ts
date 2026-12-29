import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir,mkdtemp,readFile,rm,writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ProviderFactory } from '@new-harness/llm'
import { startHostd } from '../src/hostd.ts'

/** Real installation + runtime tool call + configuration persistence / rollback. */
test('plugin settings are declared, previewed, applied to real tools and rolled back on reload failure',async()=>{
  const root=await mkdtemp(join(tmpdir(),'plugin-configuration-qa-'));const home=join(root,'home');const cwd=join(root,'cwd');const artifact=join(root,'configurable');const noConfig=join(root,'no-config')
  await Promise.all([home,cwd,artifact,noConfig].map(path=>mkdir(path,{recursive:true})))
  const schema={type:'object',additionalProperties:false,properties:{limit:{type:'integer',title:'Limit',default:3,minimum:1,maximum:20},style:{type:'string',title:'Style',enum:['short','full'],default:'short'},enabled:{type:'boolean',title:'Enabled',default:true}}}
  await writeFile(join(artifact,'plugin.json'),JSON.stringify({name:'configurable',version:'1.0.0',entry:'index.mjs',permissions:{tools:['configured_tool']},configSchema:schema}))
  await writeFile(join(artifact,'index.mjs'),`export function apply(ctx, api) {
    if(api.config.limit===13) throw new Error('QA intentionally rejected unlucky limit')
    if(!Object.isFrozen(api.config)) throw new Error('expected immutable config')
    ctx.tools.declare({name:'configured_tool',description:'Configurable QA tool',parameters:{type:'object',properties:{}},execute:()=>({content:JSON.stringify(api.config)})})
  }`)
  await writeFile(join(noConfig,'plugin.json'),JSON.stringify({name:'no-config',version:'1.0.0',entry:'index.mjs',permissions:{tools:[]}}));await writeFile(join(noConfig,'index.mjs'),'export function apply() {}')
  const toolResults:string[]=[];let sequence=0;let nextIsResult=false;let held=false;let release!:()=>void;let signal!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve});const ready=new Promise<void>(resolve=>{signal=resolve})
  const llmFactory:ProviderFactory=()=>({async *stream(request){
    const last=[...request.messages].reverse().find(message=>message.role==='tool')
    if(nextIsResult){nextIsResult=false;if(last===undefined)throw new Error('QA expected tool result');toolResults.push(typeof last.content==='string'?last.content:JSON.stringify(last.content));yield {type:'text-delta',text:'synthetic result'};yield {type:'done',finishReason:'stop'};return}
    if(held){signal();await gate;held=false}
    if(request.tools?.some(tool=>tool.name==='configured_tool')){nextIsResult=true;yield{type:'tool-call',name:'configured_tool',callId:`configured-${++sequence}`,arguments:'{}'};yield{type:'done',finishReason:'tool-calls'};return}
    yield{type:'text-delta',text:'synthetic'};yield{type:'done',finishReason:'stop'}
  }})
  const options={port:0,home,cwd,mode:'react',route:{provider:'test',model:'qa'},llmFactory}
  let host=await startHostd(options)
  const call=async(path:string,method='GET',body?:unknown,headers?:Record<string,string>)=>{const response=await fetch(host.url+path,{method,headers:{'content-type':'application/json',connection:'close',...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});return{status:response.status,body:await response.json() as any}}
  const endpoint='/api/plugins/configuration'
  const row=(data:any)=>data.plugins.find((plugin:any)=>plugin.name==='configurable')
  const pin=async()=>assert.equal((await call('/api/session/mode','POST',{mode:'react',pin:true})).status,200)
  const invoke=async(message:string)=>{const response=await fetch(host.url+'/api/chat',{method:'POST',headers:{'content-type':'application/json',connection:'close'},body:JSON.stringify({message})});assert.equal(response.status,200);await response.text();await new Promise(resolve=>setTimeout(resolve,25))}
  try{
    assert.equal((await call('/api/plugins/install','POST',{path:artifact})).status,200)
    assert.equal((await call('/api/plugins/install','POST',{path:noConfig})).status,200)
    const listed=await call(endpoint);assert.equal(listed.status,200);assert.equal(listed.body.plugins.find((item:any)=>item.name==='no-config').configuration,null)
    assert.deepEqual(row(listed.body).configuration.values,{limit:3,style:'short',enabled:true})
    const locked=await readFile(join(home,'plugins','plugins.lock.json'),'utf8');const artifactBytes=await readFile(join(home,'plugins','configurable','plugin.json'),'utf8')
    const initialRevision=row(listed.body).configuration.revision
    const change={name:'configurable',revision:initialRevision,patch:{limit:7,style:'full',enabled:false}}
    const preview=await call(endpoint,'POST',change);assert.equal(preview.status,200,JSON.stringify(preview.body));assert.deepEqual(preview.body.after,{limit:7,style:'full',enabled:false})
    for(const invalid of [{...change,patch:{secret:'no'}},{...change,patch:{limit:1.5}},{...change,patch:{limit:21}},{...change,patch:{style:'unlisted'}},{...change,name:'no-config'},{...change,revision:'stale'}])assert.equal((await call(endpoint,'POST',invalid)).status,400)
    assert.equal((await call(endpoint,'PUT',change)).status,400);assert.equal((await call(endpoint,'PUT',{...change,confirm:true},{origin:'https://invalid.example'})).status,403)
    await pin();held=true;const first=invoke('test default settings');await ready
    assert.equal((await call(endpoint,'PUT',{...change,confirm:true})).status,409);release();await first
    assert.deepEqual(JSON.parse(toolResults.at(-1)!),{limit:3,style:'short',enabled:true})
    const applied=await call(endpoint,'PUT',{...change,confirm:true});assert.equal(applied.status,200,JSON.stringify(applied.body));assert.deepEqual(row(applied.body).configuration.values,{limit:7,style:'full',enabled:false})
    assert.equal(await readFile(join(home,'plugins','plugins.lock.json'),'utf8'),locked);assert.equal(await readFile(join(home,'plugins','configurable','plugin.json'),'utf8'),artifactBytes)
    const configFile=join(home,'plugin-config','configurable.json');const beforeFailure=await readFile(configFile,'utf8')
    await invoke('test changed settings');assert.deepEqual(JSON.parse(toolResults.at(-1)!),{limit:7,style:'full',enabled:false})
    const session=await (await fetch(host.url+'/api/status')).json() as any;const failed=await call(endpoint,'PUT',{name:'configurable',revision:row(applied.body).configuration.revision,patch:{limit:13},confirm:true});assert.equal(failed.status,409,JSON.stringify(failed.body));assert.match(failed.body.error,/previous configuration restored/);assert.equal(await readFile(configFile,'utf8'),beforeFailure)
    const restored=await call(endpoint);assert.equal(row(restored.body).status,'loaded');assert.equal(row(restored.body).configuration.values.limit,7);assert.equal((await (await fetch(host.url+'/api/status')).json() as any).sessionId,session.sessionId)
    await invoke('test rollback');assert.equal(JSON.parse(toolResults.at(-1)!).limit,7)
    await host.close();host=await startHostd(options);await pin();await invoke('test restart');assert.equal(JSON.parse(toolResults.at(-1)!).limit,7)
    const reload=await call(endpoint);assert.deepEqual(row(reload.body).configuration.values,{limit:7,style:'full',enabled:false})
  }finally{release();await host.close();await rm(root,{recursive:true,force:true})}
})
