import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { createElement, act } from 'react'
import { startHostd } from '../../hostd/src/hostd.ts'
test('native Profile and plugin forms preview and apply against live hostd', {timeout:30000}, async()=>{
const output=await mkdtemp(join(dirname(fileURLToPath(import.meta.url)),'.ui-qa-'));
const studioDir=fileURLToPath(new URL('../',import.meta.url));
const work=await mkdtemp(join(tmpdir(),'compose-ui-qa-'));const home=join(work,'home');const cwd=join(work,'cwd');const plugin=join(home,'plugins','qa-ui')
await mkdir(cwd,{recursive:true});await mkdir(plugin,{recursive:true});await writeFile(join(plugin,'plugin.json'),JSON.stringify({name:'qa-ui',version:'1.0.0',entry:'index.mjs',permissions:{tools:[]},configSchema:{type:'object',additionalProperties:false,properties:{limit:{type:'integer',title:'QA Limit',default:5,minimum:1,maximum:10}}}}));await writeFile(join(plugin,'index.mjs'),'export function apply(ctx, api) { if(api.config.limit<1)throw new Error("invalid") }')
const host=await startHostd({port:0,home,cwd,route:{provider:'test',model:'qa'},llmFactory:()=>({async *stream(){yield{type:'text-delta',text:'qa'};yield{type:'done',finishReason:'stop'}}})});const html=new JSDOM('<div id="root"></div>',{url:host.url,pretendToBeVisual:true});const win=html.window
for(const key of ['window','document','location','localStorage','navigator','HTMLElement','Element','Node','Event','MouseEvent','HTMLInputElement','HTMLSelectElement','MutationObserver'])Object.defineProperty(globalThis,key,{value:key==='window'?win:(win as any)[key],configurable:true,writable:true})
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true
const originalFetch=globalThis.fetch;globalThis.fetch=((input:any,init?:any)=>originalFetch(typeof input==='string'&&input.startsWith('/')?host.url+input:input,init)) as typeof fetch
const files=['composition','plugin-configuration'];const outfiles=[] as string[]
const {createRoot}=await import('react-dom/client'); const root=createRoot(document.getElementById('root')!)
async function waitFor(predicate:()=>boolean){for(let i=0;i<200;i++){if(predicate())return;await act(async()=>{await new Promise(resolve=>setTimeout(resolve,15))})}throw new Error('UI timeout: '+document.body.textContent?.slice(0,500))}
async function click(text:string){const button=[...document.querySelectorAll('button')].find(b=>b.textContent?.trim()===text);assert.ok(button,`button ${text}`);await act(async()=>{button.click()})}
async function setField(label:string,value:string){const field=document.querySelector(`[aria-label="${label}"]`) as HTMLInputElement|HTMLSelectElement;assert.ok(field,label);await act(async()=>{const prototype=field.tagName==='SELECT'?win.HTMLSelectElement.prototype:win.HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(prototype,'value')!.set!.call(field,value);field.dispatchEvent(new win.Event('input',{bubbles:true}));field.dispatchEvent(new win.Event('change',{bubbles:true}))})}
try{
  for(const file of files){const outfile=join(output,`${file}.mjs`);await build({entryPoints:[join(studioDir,`src/surfaces/content/${file}.tsx`)],outfile,bundle:true,platform:'node',format:'esm',jsx:'automatic',external:['react','react-dom','react/jsx-runtime','react-dom/client'],loader:{'.css':'empty'}});outfiles.push(outfile)}
  const profile=await import(pathToFileURL(outfiles[0]!).href);await act(async()=>{root.render(createElement(profile.CompositionSurface))});await waitFor(()=>document.body.textContent!.includes('选择一项能力'))
  const memory=[...document.querySelectorAll('nav button')].find(b=>b.textContent?.includes('记忆'));assert.ok(memory);await act(async()=>{(memory as HTMLButtonElement).click()});await setField('启用','false');await click('预览并验证');await waitFor(()=>document.body.textContent!.includes('实际写入的参数'))
  assert.ok(document.body.textContent!.includes('停用'));await click('确认保存并生效');await waitFor(()=>document.body.textContent!.includes('已保存并重新组装当前 Profile'))
  const after=await (await originalFetch(host.url+'/api/profile/editor')).json() as any;assert.equal(after.capabilities.find((item:any)=>item.id==='memory').fields[0].value,false)
  const pluginUI=await import(pathToFileURL(outfiles[1]!).href);await act(async()=>{root.render(createElement(pluginUI.PluginConfigurationSurface,{params:{name:'qa-ui'},close(){}}))});await waitFor(()=>document.body.textContent!.includes('QA Limit'));await setField('QA Limit','8');await click('预览并验证');await waitFor(()=>document.body.textContent!.includes('参数变更'));await click('确认保存并生效');await waitFor(()=>document.body.textContent!.includes('配置已保存并重新加载插件'))
  const plugins=await (await originalFetch(host.url+'/api/plugins/configuration')).json() as any;assert.equal(plugins.plugins.find((item:any)=>item.name==='qa-ui').configuration.values.limit,8)
}finally{await act(async()=>root.unmount());html.window.close();await host.close();await rm(work,{recursive:true,force:true});await rm(output,{recursive:true,force:true});globalThis.fetch=originalFetch}
})
