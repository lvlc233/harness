import { useEffect, useState } from 'react'
import { request } from '@new-harness/client-ui-core/harness-runtime'
import { Action, Chip, Failure, Loading, Section, errorText, useAsync } from './shared'
import '../../styles/composition.css'

type Scalar = boolean | number
interface Field { key: string; title: string; schema: Record<string, unknown>; value?: Scalar }
interface Capability { id: string; title: string; description: string; scope: 'host' | 'session'; mounted: boolean; fields: readonly Field[]; note?: string }
interface Snapshot { name: string; revision: string; matched: boolean; capabilities: readonly Capability[]; warnings: readonly string[] }
interface Preview { row: string; revision: string; before: Record<string, Scalar>; after: Record<string, Scalar> }
const api = '/profile/editor'
const display = (value: Scalar | undefined) => value === undefined ? '继承默认' : typeof value === 'boolean' ? (value ? '启用' : '停用') : String(value)

/** Independent profile composition surface based on the running host's declared bundle schemas. */
export function CompositionSurface() {
  const query = useAsync<Snapshot>(signal=>request(api,{signal}))
  const [saved,setSaved] = useState<Snapshot>()
  const [selected,setSelected] = useState<string>()
  const [draft,setDraft] = useState<Record<string,string>>({})
  const [preview,setPreview] = useState<Preview>()
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState<string>()
  const [notice,setNotice] = useState<string>()
  const snapshot=saved??query.data
  const row=snapshot?.capabilities.find(item=>item.id===selected)
  useEffect(()=>{setDraft({});setPreview(undefined);setError(undefined)},[selected,snapshot?.revision])
  const refresh=()=>{setSaved(undefined);query.reload();setPreview(undefined);setDraft({});setNotice(undefined)}
  const change=(key:string,value:string)=>{setDraft(prev=>({...prev,[key]:value}));setPreview(undefined);setError(undefined)}
  const apply=async(kind:'preview'|'save'|'reload')=>{
    if(!snapshot||busy)return
    setBusy(true);setError(undefined);setNotice(undefined)
    try {
      if(kind==='reload') {
        const next=await request<Snapshot>(api,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({action:'reload',confirm:true})});setSaved(next);setNotice('已重新加载保存的 Profile。');return
      }
      if(!row)return
      const patch:Record<string,Scalar>={}
      for(const field of row.fields){const text=draft[field.key];if(text===undefined||text==='')continue;patch[field.key]=field.schema.type==='boolean'?text==='true':Number(text)}
      const body={row:row.id, revision:snapshot.revision,patch}
      if(kind==='preview')setPreview(await request<Preview>(api,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}))
      else {const next=await request<Snapshot>(api,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({...body,confirm:true})});setSaved(next);setPreview(undefined);setDraft({});setNotice('已保存并重新组装当前 Profile。')}
    }catch(err){setError(errorText(err))}finally{setBusy(false)}
  }
  if(query.loading&&!snapshot)return <Loading label="正在读取当前 Profile 的能力声明"/>
  if(!snapshot)return <Failure message={query.error??'当前宿主未提供能力组装接口'} onRetry={refresh}/>
  const editable=snapshot.capabilities.filter(item=>item.mounted&&item.fields.length>0)
  const noneditable=snapshot.capabilities.filter(item=>!editable.includes(item))
  return <div className="composition-root">
    <header className="composition-intro">
      <div><div className="sf-meta-text">当前 Profile</div><h2>{snapshot.name}</h2><p>按工作需要选择和调整真实能力。这里配置 Bundle 组件；单独安装的插件请在「扩展」管理。</p></div>
      <Action icon="refresh" onClick={refresh} disabled={busy}>刷新</Action>
    </header>
    {query.error&&<Failure message={query.error} onRetry={refresh}/>}
    {!snapshot.matched&&<div className="composition-warning"><p>磁盘上的 Profile 与运行中的组装版本不同。请先结束运行工作，确认重新加载。</p><Action tone="primary" busy={busy} onClick={()=>void apply('reload')}>重新加载已保存配置</Action></div>}
    {notice&&<p className="composition-notice" role="status">{notice}</p>}
    {error&&<Failure message={error}/>}
    <div className="composition-layout">
      <nav aria-label="可配置能力" className="composition-list">
        <h3>可配置能力 <span>{editable.length}</span></h3>
        {editable.length===0&&<p>当前 Profile 没有开放的参数。</p>}
        {editable.map(item=><button type="button" aria-pressed={row?.id===item.id} key={item.id} disabled={busy} onClick={()=>setSelected(item.id)}><strong>{item.title}</strong><span>{item.scope==='session'?'会话':'宿主'} · {display(item.fields.find(field=>field.key==='enabled')?.value)}</span></button>)}
      </nav>
      <main className="composition-editor" aria-label="能力详情">
        {row===undefined?<div className="composition-empty"><h3>选择一项能力</h3><p>查看它的用途、当前配置，并验证更改后再提交。</p></div>:<>
          <h3>{row.title} <Chip>{row.scope==='session'?'会话组件':'宿主组件'}</Chip></h3><p>{row.description}</p><div className="sf-meta-text">{row.id}</div>
          {row.fields.map(field=> <label className="sf-field composition-field" key={field.key}><span>{field.title}</span><small>当前：{display(field.value)}</small>
            {field.schema.type==='boolean'?<select aria-label={field.title} className="sf-input" disabled={busy||!snapshot.matched} value={draft[field.key]??''} onChange={e=>change(field.key,e.target.value)}><option value="">不修改（{display(field.value)}）</option><option value="true">启用</option><option value="false">停用</option></select>:<input aria-label={field.title} className="sf-input" type="number" disabled={busy||!snapshot.matched} value={draft[field.key]??''} placeholder={display(field.value)} step={field.schema.type==='integer'?1:'any'} min={typeof field.schema.minimum==='number'?field.schema.minimum:undefined} max={typeof field.schema.maximum==='number'?field.schema.maximum:undefined} onChange={e=>change(field.key,e.target.value)}/>}
          </label>)}
          <Action tone="primary" busy={busy} disabled={!snapshot.matched || !Object.values(draft).some(value=>value!=='')} onClick={()=>void apply('preview')}>预览并验证</Action>
          {preview&&<div className="composition-preview"><h4>实际写入的参数</h4>{Object.entries(preview.after).map(([key,value])=><p key={key}>{row.fields.find(x=>x.key===key)?.title??key}：{display(preview.before[key])} → <strong>{display(value)}</strong></p>)}<p>确认后将原子写入 Profile 清单并重建运行组件。历史会话保留，但未触发的内存提醒可能丢失；运行中的 Agent 和后台作业会阻止重载。</p><div><Action onClick={()=>setPreview(undefined)} disabled={busy}>返回修改</Action><Action tone="primary" busy={busy} onClick={()=>void apply('save')}>确认保存并生效</Action></div></div>}
        </>}
      </main>
    </div>
    <details className="composition-diagnostics"><summary>其他运行组件 ({noneditable.length})</summary><p>基础组件、未声明参数的行和未组装的行。此处仅说明实际状态，不提供虚假的配置入口。</p>{noneditable.map(item=><div className="composition-diagnostic-row" key={item.id}><div><strong>{item.title}</strong><span className="sf-meta-text">{item.id}</span><p>{item.description} {item.note}</p></div><Chip tone={item.mounted?'neutral':'warning'}>{item.mounted?'已组装':'未组装'}</Chip></div>)}</details>
    {snapshot.warnings.length>0&&<Section title="组装诊断">{snapshot.warnings.map((warning,index)=><p key={index} className="sf-meta-text">{warning}</p>)}</Section>}
  </div>
}
