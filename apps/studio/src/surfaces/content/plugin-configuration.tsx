import { useEffect, useState } from 'react'
import { request } from '@new-harness/client-ui-core/harness-runtime'
import type { SurfaceRenderProps } from '../../runtime/surfaces'
import { Action, Chip, Failure, Loading, errorText, useAsync } from './shared'
import '../../styles/composition.css'

type Value=boolean|number|string
interface Field{type:'boolean'|'number'|'integer'|'string';title:string;description?:string;default:Value;minimum?:number;maximum?:number;enum?:readonly string[]}
interface Plugin{ name:string;description?:string;status?:string;error?:string;configuration:{schema:{properties:Record<string,Field>};values:Record<string,Value>;revision:string;error?:string}|null }
interface Snapshot{plugins:readonly Plugin[]}
interface Preview{name:string;revision:string;before:Record<string,Value>;after:Record<string,Value>}
const path='/plugins/configuration'
const display=(value:Value|undefined)=>value===undefined?'未设置':typeof value==='boolean'?(value?'启用':'停用'):String(value)
const statuses:Record<string,string>={loaded:'已加载',disabled:'已停用',failed:'加载失败',blocked:'依赖未满足'}

/** Per-plugin detail and parameters, rendered only from the actual declared schema. */
export function PluginConfigurationSurface({params}:SurfaceRenderProps){
  const query=useAsync<Snapshot>(signal=>request(path,{signal}))
  const [saved,setSaved]=useState<Snapshot>()
  const [selected,setSelected]=useState(typeof params.name==='string'?params.name:undefined)
  const [draft,setDraft]=useState<Record<string,string>>({})
  const [preview,setPreview]=useState<Preview>()
  const [reset,setReset]=useState(false)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState<string>()
  const [notice,setNotice]=useState<string>()
  const snapshot=saved??query.data
  const plugin=snapshot?.plugins.find(item=>item.name===selected)
  const configuration=plugin?.configuration
  useEffect(()=>{setDraft({});setPreview(undefined);setError(undefined);setReset(false)},[selected,configuration?.revision])
  const change=(key:string,value:string)=>{setDraft(prev=>({...prev,[key]:value}));setPreview(undefined);setReset(false);setError(undefined)}
  const submit=async(apply:boolean,toDefaults=false)=>{
    if(!configuration||!plugin||busy)return
    setBusy(true);setError(undefined);setNotice(undefined)
    try{
      const patch:Record<string,Value>={}
      for(const [key,field] of Object.entries(configuration.schema.properties)){
        const raw=draft[key];if(raw===undefined||raw==='')continue
        patch[key]=field.type==='boolean'?raw==='true':field.type==='string'?JSON.parse(raw) as string:Number(raw)
      }
      const body={name:plugin.name,revision:configuration.revision,...(toDefaults?{reset:true}:{patch})}
      if(!apply){setReset(toDefaults);setPreview(await request<Preview>(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}))}
      else{setSaved(await request<Snapshot>(path,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({...body,confirm:true})}));setPreview(undefined);setDraft({});setNotice(plugin.status==='disabled'?'配置已保存；启用该插件时生效。':'配置已保存并重新加载插件。')}
    }catch(err){setError(errorText(err))}finally{setBusy(false)}
  }
  if(query.loading&&!snapshot)return <Loading label="正在读取已安装插件的配置声明"/>
  if(!snapshot)return <Failure message={query.error??'宿主未提供插件配置接口'} onRetry={query.reload}/>
  return <div className="composition-root"><header className="composition-intro"><div><h2>插件详情与参数</h2><p>参数由插件清单声明，独立保存；不会修改插件包或锁定的工件。未声明参数的插件不显示配置表单。</p></div><Action icon="refresh" disabled={busy} onClick={()=>{setSaved(undefined);query.reload();setDraft({});setPreview(undefined);setNotice(undefined)}}>刷新</Action></header>
  {notice&&<p role="status" className="composition-notice">{notice}</p>}{error&&<Failure message={error}/>}
  <div className="composition-layout"><nav aria-label="已安装插件" className="composition-list"><h3>插件 <span>{snapshot.plugins.length}</span></h3>
  {snapshot.plugins.length===0&&<p>当前 Profile 没有安装插件。</p>}
  {snapshot.plugins.map(item=><button key={item.name} type="button" aria-pressed={item.name===selected} disabled={busy} onClick={()=>setSelected(item.name)}><strong>{item.name}</strong><span>{statuses[item.status??'']??'状态未知'} · {item.configuration?`${Object.keys(item.configuration.schema.properties).length} 个参数`:'无已声明参数'}</span></button>)}
  </nav><main aria-label="插件参数详情" className="composition-editor">
  {!plugin?<div className="composition-empty"><h3>选择一个插件</h3><p>查看它的说明、状态和真实可配置参数。</p></div>:<><h3>{plugin.name}<Chip>{statuses[plugin.status??'']??'状态未知'}</Chip></h3><p>{plugin.description??'插件未声明描述。'}</p>{plugin.error&&<Failure message={plugin.error}/>}
  {!configuration||Object.keys(configuration.schema.properties).length===0?<p>这个插件没有声明可配置参数。没有通用的虚拟配置项。</p>:<>
    {configuration.error&&<div className="composition-warning"><strong>已保存的参数无效，默认值尚未生效。</strong><p>{configuration.error}</p></div>}
    {Object.entries(configuration.schema.properties).map(([key,field])=><label className="sf-field composition-field" key={key}><span>{field.title}</span><small>{field.description??key} · {configuration.error?'默认':'当前'}：{display(configuration.values[key])}</small>
      {field.type==='boolean'?<select aria-label={field.title} className="sf-input" disabled={busy||!!configuration.error} value={draft[key]??''} onChange={e=>change(key,e.target.value)}><option value="">不修改</option><option value="true">启用</option><option value="false">停用</option></select>:field.type==='string'?<select aria-label={field.title} className="sf-input" disabled={busy||!!configuration.error} value={draft[key]??''} onChange={e=>change(key,e.target.value)}><option value="">不修改</option>{field.enum?.map(option=><option key={option} value={JSON.stringify(option)}>{option}</option>)}</select>:<input aria-label={field.title} className="sf-input" type="number" value={draft[key]??''} placeholder={display(configuration.values[key])} disabled={busy||!!configuration.error} step={field.type==='integer'?1:'any'} min={field.minimum} max={field.maximum} onChange={e=>change(key,e.target.value)}/>}
    </label>)}
    <div className="composition-preview-actions"><Action tone="primary" busy={busy} disabled={!!configuration.error||!Object.values(draft).some(value=>value!=='')} onClick={()=>void submit(false)}>预览并验证</Action><Action disabled={busy} onClick={()=>void submit(false,true)}>恢复声明默认值</Action></div>
    {preview&&<div className="composition-preview"><h4>{reset?'恢复插件默认配置':'参数变更'}</h4>{Object.entries(preview.after).filter(([key,value])=>reset||preview.before[key]!==value).map(([key,value])=><p key={key}>{configuration.schema.properties[key]?.title??key}：{display(preview.before[key])} → <strong>{display(value)}</strong></p>)}<p>确认后保存到独立配置文件。宿主会重建并检查原有插件仍能加载；运行中任务会阻止重建。未触发的内存提醒可能丢失。插件执行失败将恢复之前的配置。</p><div><Action onClick={()=>setPreview(undefined)} disabled={busy}>取消</Action><Action tone="primary" busy={busy} onClick={()=>void submit(true,reset)}>确认保存并生效</Action></div></div>}
  </>}
  </>}
  </main></div></div>
}
