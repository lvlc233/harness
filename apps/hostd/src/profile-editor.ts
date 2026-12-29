/** Profile editor: narrowly exposes real, schema-declared scalar capability options. */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { loadBundles, profileOverrides, resolveComposeRows } from '@new-harness/profile'
import type { ResolvedProfile } from '@new-harness/profile'
import { normalizeCompactionConfig } from '@new-harness/compaction'
import type { CompactionConfig } from '@new-harness/compaction'

/** Editable UI scalar, deliberately not arbitrary plugin configuration or credentials. */
type Scalar = boolean | number
interface Field { readonly key: string; readonly title: string; readonly schema: Record<string, unknown>; readonly value?: Scalar }
interface Capability { readonly id: string; readonly title: string; readonly description: string; readonly scope: 'host' | 'session'; readonly mounted: boolean; readonly fields: readonly Field[]; readonly note?: string }
interface EditorSnapshot { readonly name: string; readonly revision: string; readonly capabilities: readonly Capability[]; readonly warnings: readonly string[]; readonly matched: boolean }
interface Source { readonly text?: string; readonly revision: string; readonly manifest: Record<string, unknown> }
interface Plan { readonly revision: string; readonly row: string; readonly before: Record<string, Scalar>; readonly after: Record<string, Scalar>; readonly text: string; readonly previous?: string }
/** Only these genuine builtin parameters get a form. Unknown/custom rows are inspection-only. */
const labels: Readonly<Record<string, readonly [string, string, readonly string[]]>> = {
  records: ['事件记录', '保存 Agent 工作过程，供历史与回放使用。', []],
  llm: ['模型服务', '向已配置的模型端点发起请求。', []],
  context: ['上下文组装', '构建每一轮模型看到的上下文。', []],
  tools: ['工具注册', '发现和调用当前能力所提供的工具。', []],
  'session-persistence': ['会话持久化', '保存和恢复会话记录。', []],
  'agent-loop': ['Agent 执行', '推进模型推理与工具调用。', []],
  memory: ['记忆', '读取和更新 Harness 的持久记忆。', ['enabled']],
  skills: ['技能', '从技能目录载入技能并提供给 Agent 使用。', ['enabled']],
  mcp: ['MCP 连接', '为 Agent 接入已经配置的 MCP 服务。', ['enabled']],
  lsp: ['代码语言服务', '使用已配置的语言服务器理解代码。', ['enabled']],
  'session-tools': ['会话辅助', '提供会话读取和管理工具。', ['enabled']],
  environment: ['环境上下文', '让 Agent 了解当前工作环境。', ['enabled']],
  present: ['界面呈现', '让 Agent 请求在工作台呈现实际能力。', ['enabled']],
  subagents: ['子 Agent', '启用本地子 Agent 执行；团队与委派依赖它。', ['enabled']],
  team: ['团队协作', '提供团队协作工具，依赖子 Agent 能力。', ['enabled']],
  delegate: ['委派', '由子 Agent 能力提供，不可单独配置。', []],
  telemetry: ['运行遥测', '控制本地运行遥测记录。', ['enabled']],
  feedback: ['反馈', '提供会话反馈工具。', ['enabled']],
  goal: ['目标', '提供目标记录与读取工具。', ['enabled']],
  'project-instructions': ['项目说明', '从工作目录读取项目说明并交给 Agent。', ['enabled']],
  browser: ['浏览器服务', '提供本地浏览器运行能力。浏览器工具依赖它。', ['enabled', 'timeoutMs', 'waitMs', 'width', 'height']],
  'tool-browser': ['浏览器工具', '给 Agent 提供浏览器操作工具，依赖浏览器服务。', ['enabled', 'timeoutMs', 'maxChars']],
  plugins: ['插件装载', '装载本 Profile 安装的插件。插件配置由各自契约定义。', []],
  sandbox: ['执行权限隔离', '约束工具访问与执行范围；本编辑器不改变安全策略。', []],
  compaction: ['上下文压缩', '控制长对话历史如何压缩及保留，减少上下文溢出。', ['auto', 'contextWindow', 'historyBudgetTokens', 'thresholdRatio', 'headroomTokens', 'retainTokens', 'retainRatio', 'pruneTokens', 'pruneHeadRatio']],
  schedule: ['定时提醒', '提供进程内的一次性提醒；重载可能丢失尚未触发的提醒。', []],
}
const fieldNames: Readonly<Record<string,string>> = { enabled:'启用', auto:'自动压缩', contextWindow:'上下文窗口（Token）', historyBudgetTokens:'历史预算（Token）', thresholdRatio:'触发比例', headroomTokens:'预留 Token', retainTokens:'保留 Token', retainRatio:'保留比例', pruneTokens:'修剪 Token', pruneHeadRatio:'修剪头部比例', timeoutMs:'超时（毫秒）', waitMs:'等待（毫秒）', width:'宽度（像素）', height:'高度（像素）', maxChars:'最大返回字符数' }
/** Convert an unknown manifest object only after checking its shape. */
function obj(x: unknown): Record<string, unknown> | undefined { return typeof x === 'object' && x !== null && !Array.isArray(x) ? x as Record<string, unknown> : undefined }
/** Read current persisted manifest with an optimistic revision; no manifest contents go over HTTP. */
export async function readProfileSource(file: string): Promise<Source> {
  let text: string | undefined
  try { text = await readFile(file, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const manifest = text === undefined ? {} : obj(JSON.parse(text.replace(/^\uFEFF/, '')))
  if (manifest === undefined) throw new Error('Profile must be an object')
  return { ...(text === undefined ? {} : { text }), revision: text === undefined ? 'missing' : createHash('sha256').update(text).digest('hex'), manifest }
}
/** Read immutable effective rows using exactly the same assembly resolver as the runtime. */
async function inspect(profile: ResolvedProfile) {
  const bundles = await loadBundles(profile.bundles, profile.dir === undefined ? undefined : {baseDir:profile.dir})
  const active = resolveComposeRows(bundles, profileOverrides(bundles, profile))
  const declared = resolveComposeRows(bundles)
  return { active, declared }
}
/** Project actual resolved rows; never serialize unknown config objects or secret-bearing fields. */
export async function profileEditorSnapshot(profile: ResolvedProfile, source: Source, activeRevision: string): Promise<EditorSnapshot> {
  const {active, declared} = await inspect(profile)
  const project = (scope: 'host' | 'session', originals: typeof declared.rows, mountedRows: typeof active.rows): Capability[] => originals.map(original => {
    const row = mountedRows.find(item => item.id === original.id)
    const descriptor = labels[original.id]
    const props = obj(row?.configSchema?.properties)
    const fields = (descriptor?.[2] ?? []).flatMap(key => {
      const schema = obj(props?.[key]); if (!schema || !['boolean','number','integer'].includes(String(schema.type))) return []
      const value = row?.config?.[key]
      const safeSchema = Object.fromEntries(Object.entries(schema).filter(([k,v])=>['type','minimum','maximum','exclusiveMinimum','exclusiveMaximum','default'].includes(k)&&(typeof v==='number'||typeof v==='boolean'||k==='type')))
      return [{ key, title: fieldNames[key] ?? key, schema: safeSchema, ...(typeof value === 'boolean' || typeof value === 'number' ? {value} : {}) }]
    })
    return {id:original.id,title:descriptor?.[0] ?? original.id,description:descriptor?.[1] ?? 'Bundle 声明的运行组件。未提供可编辑的安全参数。',scope,mounted:row!==undefined,fields,...(row===undefined?{note:'当前清单移除了该行。通过 Profile 清单组装，而不是在这里假装可以启用。'}:fields.length===0?{note:'此组件未在编辑器中开放参数；并非独立安装的插件。'}:{})}
  })
  return { name:profile.name,revision:source.revision,matched:source.revision===activeRevision,capabilities:[...project('host',declared.rows,active.rows),...project('session',declared.sessionRows,active.sessionRows)],warnings:[...profile.warnings,...active.warnings] }
}
/** Validate a scalar against the real schema subset, rejecting values silently ignored by runtime. */
function validateField(field: Field, value: unknown): asserts value is Scalar {
  const schema = field.schema
  if (schema.type === 'boolean') { if(typeof value==='boolean') return; throw new Error(`${field.key} must be boolean`) }
  if(typeof value!=='number'||!Number.isFinite(value)|| (schema.type==='integer'&&!Number.isInteger(value))) throw new Error(`${field.key} must be a finite ${schema.type}`)
  if(typeof schema.minimum==='number'&&value<schema.minimum||typeof schema.maximum==='number'&&value>schema.maximum||typeof schema.exclusiveMinimum==='number'&&value<=schema.exclusiveMinimum||typeof schema.exclusiveMaximum==='number'&&value>=schema.exclusiveMaximum) throw new Error(`${field.key} is outside its schema range`)
  if(['timeoutMs','waitMs','width','height','maxChars'].includes(field.key)&&value<=0) throw new Error(`${field.key} must be positive`)
}
/** Validate one row patch and build a preserving append-only compose override. Preview does not write. */
export async function planProfileEdit(profile: ResolvedProfile, source: Source, activeRevision: string, body: Record<string,unknown>): Promise<Plan> {
  if(body.revision!==source.revision || source.revision!==activeRevision) throw new Error('Profile changed since it was opened; reload before editing')
  const snapshot=await profileEditorSnapshot(profile,source,activeRevision)
  const row=snapshot.capabilities.find(item=>item.id===body.row)
  const patch=obj(body.patch)
  if(!row||!row.mounted||!patch||Object.keys(patch).length===0) throw new Error('Select a mounted configurable row and at least one parameter')
  const {active}=await inspect(profile)
  const current=[...active.rows,...active.sessionRows].find(item=>item.id===row.id)!
  const next={...current.config}
  const before: Record<string,Scalar>={}; const after:Record<string,Scalar>={}
  for(const [key,value] of Object.entries(patch)) {
    const field=row.fields.find(item=>item.key===key); if(!field) throw new Error(`Unsupported parameter: ${key}`)
    validateField(field,value); if(field.value!==undefined) before[key]=field.value; after[key]=value; next[key]=value
  }
  if(row.id==='compaction') normalizeCompactionConfig(next as CompactionConfig)
  const enabled=(id:string)=> {const item= snapshot.capabilities.find(x=>x.id===id);return item?.mounted===true&&item.fields.find(x=>x.key==='enabled')?.value!==false}
  if(after.enabled===true&&((row.id==='team'&&!enabled('subagents'))||(row.id==='tool-browser'&&!enabled('browser')))) throw new Error('Enable the provider capability first')
  if(after.enabled===false&&((row.id==='subagents'&&enabled('team'))||(row.id==='browser'&&enabled('tool-browser')))) throw new Error('Disable the dependent capability first')
  const compose=source.manifest.compose
  if(compose!==undefined&&!Array.isArray(compose)) throw new Error('Invalid compose manifest')
  // Replace only an existing final pure config override; leave inserts and other declarations intact.
  const entries: unknown[]=[...(compose??[])];let last=-1
  for(let index=0;index<entries.length;index++) if(obj(entries[index])?.id===row.id) last=index
  if(last>=0&&Object.keys(obj(entries[last])??{}).every(key=>['id','config'].includes(key))) entries[last]={id:row.id,config:next}
  else entries.push({id:row.id,config:next})
  return {revision:source.revision,row:row.id,before,after,text:JSON.stringify({...source.manifest,compose:entries},null,2)+'\n',...(source.text===undefined?{}:{previous:source.text})}
}
