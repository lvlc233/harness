/**
 * Real Studio browser acceptance against an isolated startWebHost + scripted provider.
 * Run: npm run build:studio; npx tsx scripts/verify-studio-sessions.ts
 * Requires local Chrome or Edge. No production data or external model calls.
 */
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, readFile, writeFile, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { startWebHost } from '@new-harness/web'
import { withJudgeStub } from '../apps/web/tests/judge-stub.ts'
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms))
let browserPath=''
for(const p of ['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe']){try{await access(p);browserPath=p;break}catch{}}
if(!browserPath) throw Error('No browser')
const root=await mkdtemp(join(tmpdir(),'studio-maturity-browser-'))
const home=join(root,'home'), cwd=join(root,'workspace'), profile=join(root,'browser')
await Promise.all([mkdir(home),mkdir(cwd),mkdir(profile)])
process.env.HARNESS_DIST=resolve('apps/studio/dist')
delete process.env.OPENAI_API_KEY
delete process.env.DEEPSEEK_API_KEY
delete process.env.ANTHROPIC_API_KEY
const host=await startWebHost({port:0,host:'127.0.0.1',home,cwd,mode:'chat',route:{provider:'scripted',model:'fixture'},llmFactory:withJudgeStub(()=>({async *stream(){yield {type:'text-delta',text:'QA fixture reply'};yield {type:'done',finishReason:'stop'}}}))})
const api=async(path:string,method='GET',body?:unknown,sessionId?:string)=>{
 const headers:Record<string,string>={}; if(body!==undefined)headers['content-type']='application/json'; if(sessionId!==undefined)headers['x-session-id']=sessionId
 const res=await fetch(host.url+path,{method,headers,...(body===undefined?{}:{body:JSON.stringify(body)})}); const text=await res.text();if(!res.ok)throw Error(res.status+': '+text);return path==='/api/chat'?text:JSON.parse(text)
}
const ids:string[]=[]
for(const title of ['QA A','QA B','QA C']){
  const {sessionId}=await api('/api/session','POST',{mode:title==='QA C'?'react':'chat'})
  await api('/api/chat','POST',{message:title},sessionId)
  await api('/api/sessions/metadata','PATCH',{id:sessionId,title})
  ids.push(sessionId)
}
const list=async()=> (await api('/api/sessions')).sessions as {id:string,title?:string}[]
const child=spawn(browserPath,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-extensions','--proxy-server=direct://','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore',windowsHide:true})
let ws:WebSocket|undefined
try{
 let port=''
 for(let i=0;i<100&&!port;i++){try{port=(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]!}catch{await sleep(150)}}
 if(!port)throw Error('browser CDP startup failed')
 const pages=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json() as any[]
 ws=new WebSocket(pages.find(p=>p.type==='page').webSocketDebuggerUrl)
 await new Promise<void>((res,rej)=>{ws!.addEventListener('open',()=>res(),{once:true});ws!.addEventListener('error',()=>rej(Error('websocket failed')),{once:true})})
 let requestId=0
 const pending=new Map<number,{resolve:(value:any)=>void,reject:(error:Error)=>void}>()
 ws.addEventListener('message',e=>{const m=JSON.parse(String(e.data));if(!m.id)return;const p=pending.get(m.id);if(!p)return;pending.delete(m.id);m.error?p.reject(Error(JSON.stringify(m.error))):p.resolve(m.result)})
 const send=(method:string,params:any={})=>new Promise<any>((resolve,reject)=>{const id=++requestId;pending.set(id,{resolve,reject});ws!.send(JSON.stringify({id,method,params}))})
 const ev=async(expr:string)=>{const r=await send('Runtime.evaluate',{expression:expr,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result.value}
 const wait=async(expr:string,label:string)=>{for(let i=0;i<250;i++){const r=await ev(expr);if(r)return r;await sleep(125)}throw Error('timeout '+label+' '+await ev('document.body.innerText'))}
 const click=async(expr:string,label:string)=>{const box=await ev('(()=>{const e='+expr+';if(!e||e.disabled)return null;e.scrollIntoView({block:"nearest"});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');if(!box)throw Error('cannot click '+label+' '+await ev('document.body.innerText'));await send('Input.dispatchMouseEvent',{type:'mousePressed',...box,button:'left',clickCount:1});await send('Input.dispatchMouseEvent',{type:'mouseReleased',...box,button:'left',clickCount:1});await sleep(200)}
 const button=(label:string)=>'Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()==='+JSON.stringify(label)+'||b.getAttribute("aria-label")==='+JSON.stringify(label)+')'
 await send('Page.enable');await send('Runtime.enable');await send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});console.log('navigate', host.url, await send('Page.navigate',{url:host.url}));await sleep(1500)
 await wait('document.querySelector(".composer-input") !== null','composer')
 await wait('!document.body.innerText.includes("正在连接")','host connected')
 let count=(await list()).length
 // 10 new-session activations through user-visible command center; no persisted blank records.
 for(let i=0;i<10;i++){
   await click(button('命令Ctrl K'),'open command')
   await wait(button('新建会话空白对话')+' != null','new draft command')
   await click(button('新建会话空白对话'),'new draft')
 }
 assert.equal((await list()).length,count)
 console.log('PASS ten new draft commands, count unchanged',count)
 const openSession = async (title:string) => {
   const commandExpr='Array.from(document.querySelectorAll("button")).find(b=>b.getAttribute("aria-label")==="打开命令中心"||b.textContent.trim()==="命令Ctrl K")'
   await click(commandExpr,'open command center from '+title)
   await wait(button('管理和删除会话会话管理')+' != null','manage command')
   await click(button('管理和删除会话会话管理'),'open session manager')
   const row='Array.from(document.querySelectorAll(".sf-row-hit")).find(b=>b.textContent.includes('+JSON.stringify(title)+'))'
   await wait(row+' != null','session row '+title)
   await click(row,'open '+title)
   await wait('document.body.innerText.includes("QA fixture reply")','session history load')
 }
 const typeText=async(text:string)=>{
   await ev('document.querySelector(".composer-input").focus()')
   await send('Input.insertText',{text})
   await sleep(100)
 }
 const currentDraft=()=>ev('document.querySelector(".composer-input").value')
 await typeText('hero work in progress')
 await openSession('QA A')
 assert.equal(await currentDraft(),'')
 await typeText('unsent A')
 await openSession('QA B')
 assert.equal(await currentDraft(),'')
 await typeText('unsent B')
 await openSession('QA A')
 assert.equal(await currentDraft(),'unsent A')
 await send('Page.reload')
 await wait('document.querySelector(".composer-input") !== null && !document.querySelector(".composer-input").disabled','reload composer')
 await wait('document.querySelector(".composer-input").value === "unsent A"','A draft restored')
 await openSession('QA B')
 assert.equal(await currentDraft(),'unsent B')
 const fromSession='Array.from(document.querySelectorAll("button")).find(b=>b.getAttribute("aria-label")==="新建会话")'
 await click(fromSession,'new session from saved')
 await wait('document.querySelector(".composer-input").value === "hero work in progress"','workspace draft restored')
 assert.equal((await list()).length,count)
 console.log('PASS A/B/workspace drafts separated and retained after reload')
 // Pause a genuine file-upload response while its owning session is changed.
 await openSession('QA A')
 const attachmentPath=join(cwd,'qa-attachment-A.txt')
 await writeFile(attachmentPath,'scripted fixture upload A only')
 let pausedUpload:string|undefined
 ws.addEventListener('message',event=>{const m=JSON.parse(String(event.data));if(m.method==='Fetch.requestPaused') pausedUpload=m.params.requestId})
 await send('Fetch.enable',{patterns:[{urlPattern:'*/api/attachments',requestStage:'Response'}]})
 await send('DOM.enable')
 const tree=await send('DOM.getDocument')
 const node=await send('DOM.querySelector',{nodeId:tree.root.nodeId,selector:'.composer-file-input'})
 await send('DOM.setFileInputFiles',{nodeId:node.nodeId,files:[attachmentPath]})
 for(let i=0;i<100&&!pausedUpload;i++) await sleep(100)
 if(!pausedUpload) throw Error('real attachment upload did not reach response')
 await openSession('QA B')
 assert.equal(await currentDraft(),'unsent B')
 assert.equal(await ev('document.querySelector(".composer-attachments")?.textContent?.includes("qa-attachment-A.txt")??false'),false)
 await send('Fetch.continueRequest',{requestId:pausedUpload})
 await send('Fetch.disable')
 await sleep(600)
 assert.equal(await ev('document.querySelector(".composer-attachments")?.textContent?.includes("qa-attachment-A.txt")??false'),false)
 await openSession('QA A')
 await wait('document.querySelector(".composer-attachments")?.textContent?.includes("qa-attachment-A.txt")','attachment restored to original A')
 await send('Page.reload')
 await wait('document.querySelector(".composer-input")?.value === "unsent A"','A draft after attachment reload')
 await wait('document.querySelector(".composer-attachments")?.textContent?.includes("qa-attachment-A.txt")','A attachment after reload')
 console.log('PASS real delayed upload and persisted attachment isolated to A across switch and reload')
 // Reference a real workspace file through the files surface, not a synthetic tag.
 await click('Array.from(document.querySelectorAll("button")).find(b=>b.getAttribute("aria-label")==="打开命令中心")','file command')
 await wait(button('文件查看')+' != null','file command row')
 await click(button('文件查看'),'file surface')
 await wait('Array.from(document.querySelectorAll(".sf-tree-row")).some(b=>b.textContent.includes("qa-attachment-A.txt"))','file tree')
 await click('Array.from(document.querySelectorAll(".sf-tree-row")).find(b=>b.textContent.includes("qa-attachment-A.txt"))','real file')
 await wait(button('引用到消息')+' != null','reference action')
 await click(button('引用到消息'),'reference to A')
 await wait('document.querySelector(".composer-attachments")?.textContent?.includes("引用路径")','reference chip')
 await openSession('QA B')
 assert.equal(await ev('document.querySelector(".composer-attachments")?.textContent?.includes("引用路径")??false'),false)
 await openSession('QA A')
 await wait('document.querySelector(".composer-attachments")?.textContent?.includes("引用路径")','reference remains A')
 await send('Page.reload')
 await wait('document.querySelector(".composer-attachments")?.textContent?.includes("引用路径")','reference survives reload')
 console.log('PASS actual workspace reference isolated and persisted')
 // Verify tool-mode left rail, then return to hero without creating a server session.
 await openSession('QA C')
 await wait('document.querySelector(".session-rail-new") !== null','tool mode new-session rail')
 await click('document.querySelector(".session-rail-new")','rail new draft')
 assert.equal((await list()).length,count)
 await wait('document.querySelector(".composer-input")?.value === "hero work in progress"','draft after rail')
 // First send twice in quick succession must create just one stored session.
 await ev('(()=>{const b=document.querySelector("button[aria-label=发送消息]");b.click();b.click();return true})()')
 await wait('document.body.innerText.includes("QA fixture reply")','first send')
 await sleep(600)
 assert.equal((await list()).length,count + 1)
 count += 1
 console.log('PASS first-send double click creates exactly one session')
 await click('Array.from(document.querySelectorAll("button")).find(b=>b.getAttribute("aria-label")==="新建会话")','return to empty draft')
 assert.equal(await currentDraft(),'')
 // Slash path starts a draft, not a stored session. Chromium receives real typed input.
 await typeText('/')
 await wait('document.querySelector(".slash-menu") !== null','slash menu')
 const slashNew='Array.from(document.querySelectorAll(".slash-menu button")).find(b=>b.textContent.includes("新建会话"))'
 await wait(slashNew+' != null','slash new command')
 await click(slashNew,'slash new draft')
 assert.equal((await list()).length,count)
 console.log('PASS slash and left rail create no empty sessions')
 // A late first-send receipt must not overwrite what was typed while the host created the session.
 await typeText('old pending submission')
 let pauseCreation:string|undefined
 const onCreation=(event:MessageEvent)=>{const m=JSON.parse(String(event.data));if(m.method!=='Fetch.requestPaused')return; if(m.params.request.method==='POST') pauseCreation=m.params.requestId;else void send('Fetch.continueRequest',{requestId:m.params.requestId})}
 ws.addEventListener('message',onCreation)
 await send('Fetch.enable',{patterns:[{urlPattern:'*/api/session',requestStage:'Response'}]})
 await click(button('发送消息'),'send while creation is delayed')
 for(let i=0;i<100&&!pauseCreation;i++) await sleep(100)
 if(!pauseCreation) throw Error('session create was not intercepted')
 await ev('document.querySelector(".composer-input").select()')
 await send('Input.insertText',{text:'new text while waiting'})
 assert.equal(await currentDraft(),'new text while waiting')
 await send('Fetch.continueRequest',{requestId:pauseCreation})
 await send('Fetch.disable')
 ws.removeEventListener('message',onCreation)
 await sleep(1300)
 assert.equal(await currentDraft(),'new text while waiting')
 assert.equal((await list()).length,count+1)
 count+=1
 console.log('PASS late first-send receipt did not clear new text or move the user')
 await wait(button('命令Ctrl K')+' != null','hero command center');await click(button('命令Ctrl K'),'command center')
 await wait(button('管理和删除会话会话管理')+' != null','manage command')
 await click(button('管理和删除会话会话管理'),'manage command')
 await wait(button('管理会话')+' != null','management')
 await click(button('管理会话'),'manage')
 await click('Array.from(document.querySelectorAll("input[type=checkbox]")).find(e=>e.getAttribute("aria-label").startsWith("选择 QA B"))','B')
 await click('Array.from(document.querySelectorAll("input[type=checkbox]")).find(e=>e.getAttribute("aria-label").startsWith("选择 QA C"))','C')
 await click(button('删除所选'),'delete selected')
 await wait(button('确认删除 2 个会话')+' != null','confirmation')
 assert.equal((await list()).length,count)
 // Request not delivered because browser is offline: no server record or local list is erased.
 await send('Network.enable')
 await send('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0})
 await click(button('确认删除 2 个会话'),'offline confirmation')
 await wait('document.body.innerText.includes("删除请求失败")','offline failure')
 assert.equal((await list()).length,count)
 assert.equal(await ev('Array.from(document.querySelectorAll(".sf-row-hit")).some(b=>b.textContent.includes("QA B"))'),true)
 console.log('PASS offline deletion failure preserves records and visible list')
 await send('Network.emulateNetworkConditions',{offline:false,latency:0,downloadThroughput:-1,uploadThroughput:-1})
 await click(button('确认删除 2 个会话'),'confirm 2')
 await wait('document.body.innerText.includes("已删除 2 个会话")','deleted toast')
 const remaining=await list()
 assert.equal(remaining.some(r=>r.id===ids[0]),true)
 assert.equal(remaining.some(r=>r.id===ids[1]||r.id===ids[2]),false)
 const shot=await send('Page.captureScreenshot',{format:'png'})
 await mkdir(resolve('tmp'),{recursive:true})
 await writeFile(resolve('tmp','session-management-browser.png'),Buffer.from(shot.data,'base64'))
 await send('Page.reload')
 await wait('document.querySelector(".composer-input") !== null && !document.querySelector(".composer-input").disabled','reload composer');await sleep(800)
 assert.equal((await list()).some(r=>r.id===ids[0]),true)
 // Clear all via the same management surface. No production data in this temp home.
 await wait(button('命令Ctrl K')+' != null','hero command center');await click(button('命令Ctrl K'),'command center')
 await wait(button('管理和删除会话会话管理')+' != null','manage after reload')
 await click(button('管理和删除会话会话管理'),'manage command')
 await wait(button('管理会话')+' != null','manage after reload')
 await click(button('管理会话'),'manage')
 const clearLabel='清空全部（'+remaining.length+'）'
 await click(button(clearLabel),'clear all')
 await click(button('确认删除 '+remaining.length+' 个会话'),'confirm clear')
 await wait('document.body.innerText.includes("已删除 '+remaining.length+' 个会话")','clear success')
 assert.equal((await list()).some(r=>remaining.some(old=>old.id===r.id)),false)
 console.log('PASS browser multi-select, confirmation, exact-delete, refresh and clear all (scripted fixture only)')
} finally {
 ws?.close()
 child.kill()
 await host.close()
 // These are newly generated synthetic directories, never user sessions.
 await rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:200}).catch(e=>console.error('Fixture cleanup:',e.message))
}
