import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ProviderFactory } from '@new-harness/llm'
import { startHostd } from '../src/hostd.ts'

/** Exercise native hostd, not a mocked profile response or browser-only state. */
test('profile editor previews, rejects invalid changes, persists and rebuilds actual capability tools',async()=>{
  const home=await mkdtemp(join(tmpdir(),'composition-home-'));const cwd=await mkdtemp(join(tmpdir(),'composition-cwd-'))
  const dir=join(home,'profiles','default');await mkdir(dir,{recursive:true});const file=join(dir,'profile.json')
  const initial={name:'QA Profile',compose:[{id:'memory',config:{enabled:true}},{id:'telemetry',config:{enabled:false}}]}
  await writeFile(file,JSON.stringify(initial))
  let hold=true;let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve});let started!:()=>void;const ready=new Promise<void>(resolve=>{started=resolve})
  const requests:string[][]=[]
  const llmFactory:ProviderFactory=()=>({async *stream(request){requests.push(request.tools?.map(tool=>tool.name)??[]);if(hold){hold=false;started();await gate}yield {type:'text-delta',text:'synthetic response'};yield {type:'done',finishReason:'stop'}}})
  const options={port:0,home,cwd,mode:'react',route:{provider:'test',model:'qa'},llmFactory}
  const host=await startHostd(options)
  let restarted:Awaited<ReturnType<typeof startHostd>>|undefined
  const endpoint='/api/profile/editor'
  const call=async(method:string,body?:unknown,headers?:Record<string,string>)=>{const response=await fetch(host.url+endpoint,{method,headers:{'content-type':'application/json','connection':'close',...headers},...(body===undefined?{}:{body:JSON.stringify(body)})}).catch(error=>{throw new Error(`editor ${method} ${JSON.stringify(body)} failed`,{cause:error})});return{status:response.status,body:await response.json() as any}}
  try{
    const snapshot=await call('GET');assert.equal(snapshot.status,200,JSON.stringify(snapshot.body));assert.equal(snapshot.body.name,'QA Profile');assert.equal(snapshot.body.matched,true)
    const row=(snapshot.body.capabilities as any[]).find(row=>row.id==='memory');assert.equal(row.fields[0].value,true)
    assert.equal((snapshot.body.capabilities as any[]).find(row=>row.id==='sandbox').fields.length,0)
    const patch={revision:snapshot.body.revision,row:'memory',patch:{enabled:false}}
    const preview=await call('POST',patch);assert.equal(preview.status,200,JSON.stringify(preview.body));assert.deepEqual(preview.body.after,{enabled:false});assert.deepEqual(JSON.parse(await readFile(file,'utf8')),initial)
    for(const invalid of [{...patch,patch:{madeUp:1}},{...patch,patch:{enabled:'false'}},{...patch,revision:'stale'},{...patch,row:'sandbox',patch:{enabled:false}},{...patch,row:'compaction',patch:{retainTokens:100,retainRatio:.2}},{...patch,row:'subagents',patch:{enabled:false}}]) {const result=await call('POST',invalid);assert.equal(result.status,400,JSON.stringify(result.body))}
    assert.equal((await call('PUT',patch)).status,400)
    assert.equal((await call('PUT',{...patch,confirm:true},{origin:'https://not-local.invalid'})).status,403)
    const pin=await fetch(host.url+'/api/session/mode',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({mode:'react',pin:true})});assert.equal(pin.status,200,await pin.clone().text())
    const chat=fetch(host.url+'/api/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({message:'synthetic first'})}).then(async response=>{assert.equal(response.status,200);await response.text()})
    await ready
    assert.ok(requests[0]!.includes('memory_list'),JSON.stringify(requests[0]))
    const busy=await call('PUT',{...patch,confirm:true});assert.equal(busy.status,409,JSON.stringify(busy.body));assert.deepEqual(JSON.parse(await readFile(file,'utf8')),initial)
    release();await chat
    // The HTTP handler is draining the completed stream; wait until the request gate has settled.
    let result=await call('PUT',{...patch,confirm:true})
    if(result.status===409){await new Promise(resolve=>setTimeout(resolve,50));result=await call('PUT',{...patch,confirm:true})}
    assert.equal(result.status,200,JSON.stringify(result.body));assert.equal(result.body.matched,true)
    assert.equal(result.body.capabilities.find((row:any)=>row.id==='memory').fields[0].value,false)
    const persisted=JSON.parse(await readFile(file,'utf8'));assert.deepEqual(persisted.compose.find((row:any)=>row.id==='telemetry'),initial.compose[1]);assert.equal(persisted.compose.find((row:any)=>row.id==='memory').config.enabled,false)
    const status=await (await fetch(host.url+'/api/status')).json() as any;assert.equal(status.sessionId,host.sessionId)
    const before=requests.length;const second=await fetch(host.url+'/api/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({message:'synthetic second'})});assert.equal(second.status,200);await second.text();assert.ok(requests.length>before);assert.ok(requests.slice(before).every(tools=>!tools.includes('memory_list')))
    await host.close();restarted=await startHostd(options)
    const reopened=await (await fetch(restarted.url+endpoint)).json() as any;assert.equal(reopened.matched,true);assert.equal(reopened.capabilities.find((row:any)=>row.id==='memory').fields[0].value,false)
  }finally{release();await restarted?.close();await host.close().catch(()=>{});await rm(home,{recursive:true,force:true});await rm(cwd,{recursive:true,force:true})}
})
