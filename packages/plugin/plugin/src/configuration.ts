/** Non-secret, schema-declared plugin configuration. Settings live outside hashed artifacts. */
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** Supported values: booleans, finite numbers and package-declared enum strings. */
export type PluginConfigValue = boolean | number | string
/** A deliberately bounded JSON Schema field; no free-form strings/credentials in v1. */
export interface PluginConfigField {
  readonly type: 'boolean' | 'number' | 'integer' | 'string'
  readonly title: string
  readonly description?: string
  readonly default: PluginConfigValue
  readonly enum?: readonly string[]
  readonly minimum?: number
  readonly maximum?: number
}
/** Schema owned by the plugin manifest and covered by its existing content hash. */
export interface PluginConfigSchema {
  readonly type: 'object'
  readonly additionalProperties: false
  readonly properties: Readonly<Record<string, PluginConfigField>>
}
/** Effective validated values passed to plugin apply and displayed by Studio. */
export type PluginConfigValues = Readonly<Record<string, PluginConfigValue>>
/** Editable snapshot. A malformed persisted file is reported, not silently discarded. */
export interface PluginConfigSnapshot {
  readonly schema: PluginConfigSchema
  readonly values: PluginConfigValues
  readonly revision: string
  readonly error?: string
}
/** Internal save plan: file path and prior bytes never leave the host. */
export interface PluginConfigPlan {
  readonly file: string
  readonly revision: string
  readonly previous?: string
  /** Revision expected after the planned bytes have been persisted. */
  readonly nextRevision: string
  readonly text: string
  readonly before: PluginConfigValues
  readonly after: PluginConfigValues
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string,unknown> : undefined
}
function validValue(field: PluginConfigField, value: unknown): value is PluginConfigValue {
  if (field.type === 'boolean') return typeof value === 'boolean'
  if (field.type === 'string') return typeof value === 'string' && field.enum?.includes(value) === true
  return typeof value === 'number' && Number.isFinite(value) && (field.type!=='integer'||Number.isSafeInteger(value))
    && (field.minimum===undefined||value>=field.minimum) && (field.maximum===undefined||value<=field.maximum)
}
/**
 * Parse the bounded JSON Schema subset. Unknown keywords, bad defaults and arbitrary strings fail installation.
 * @param raw - manifest configSchema value.
 * @returns Immutable validated schema.
 */
export function validatePluginConfigSchema(raw: unknown): PluginConfigSchema {
  const schema=object(raw)
  if(!schema||schema.type!=='object'||schema.additionalProperties!==false||Object.keys(schema).some(k=>!['type','properties','additionalProperties'].includes(k))) throw new Error('plugin.json: configSchema must be a closed object schema')
  const properties=object(schema.properties)
  if(!properties||Object.keys(properties).length>64) throw new Error('plugin.json: configSchema.properties must have at most 64 fields')
  const fields:Record<string,PluginConfigField>=Object.create(null)
  for(const [key,rawField] of Object.entries(properties)) {
    const field=object(rawField)
    if(!/^[a-zA-Z][\w-]{0,63}$/.test(key)||['constructor','prototype','__proto__'].includes(key)||!field||Object.keys(field).some(k=>!['type','title','description','default','enum','minimum','maximum'].includes(k))) throw new Error(`plugin.json: invalid configSchema field ${key}`)
    if(!['boolean','number','integer','string'].includes(String(field.type))||typeof field.title!=='string'||!field.title.trim()||field.title.length>100||field.description!==undefined&&(typeof field.description!=='string'||field.description.length>500)) throw new Error(`plugin.json: invalid configSchema type/title for ${key}`)
    if(field.type==='string') {
      if(!Array.isArray(field.enum)||field.enum.length===0||field.enum.length>64||field.enum.some(v=>typeof v!=='string'||v.length>100)||new Set(field.enum).size!==field.enum.length) throw new Error(`plugin.json: ${key} must declare a bounded enum; free-form strings are not supported`)
    }else if(field.enum!==undefined) throw new Error(`plugin.json: ${key} enum is only supported for strings`)
    const numeric=field.type==='number'||field.type==='integer'
    for(const limit of ['minimum','maximum'] as const) if(field[limit]!==undefined&&(!numeric||typeof field[limit]!=='number'||!Number.isFinite(field[limit]))) throw new Error(`plugin.json: invalid ${key}.${limit}`)
    if(typeof field.minimum==='number'&&typeof field.maximum==='number'&&field.minimum>field.maximum) throw new Error(`plugin.json: invalid bounds for ${key}`)
    const parsed=Object.freeze({...field,...(Array.isArray(field.enum)?{enum:Object.freeze([...field.enum])}:{})}) as unknown as PluginConfigField
    if(!validValue(parsed,parsed.default)) throw new Error(`plugin.json: invalid default for ${key}`)
    fields[key]=parsed
  }
  return Object.freeze({type:'object',additionalProperties:false,properties:Object.freeze(fields)})
}
function defaults(schema:PluginConfigSchema): PluginConfigValues { return Object.freeze(Object.fromEntries(Object.entries(schema.properties).map(([key,field])=>[key,field.default]))) }
function checkedValues(schema:PluginConfigSchema, raw:unknown, base:PluginConfigValues):PluginConfigValues {
  const patch=object(raw);if(!patch)throw new Error('Plugin configuration must be an object')
  const result={...base}
  for(const [key,value] of Object.entries(patch)){
    const field=Object.hasOwn(schema.properties,key)?schema.properties[key]:undefined
    if(!field||!validValue(field,value))throw new Error(`Invalid or undeclared plugin parameter: ${key}`)
    result[key]=value
  }
  return Object.freeze(result)
}
function configPath(home:string,name:string):string {
  if(!/^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error('Invalid plugin name')
  return join(home,'plugin-config',encodeURIComponent(name)+'.json')
}
function configRevision(schema:PluginConfigSchema,text:string|undefined):string {return createHash('sha256').update(JSON.stringify(schema)).update('\0').update(text??'missing').digest('hex')}
async function readSource(home:string,name:string,schema:PluginConfigSchema) {
  const file=configPath(home,name)
  let text:string|undefined
  try{const dir=await lstat(dirname(file));if(!dir.isDirectory()||dir.isSymbolicLink())throw new Error('Plugin config directory must be a real directory')}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
  try{const stat=await lstat(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>64*1024)throw new Error('Plugin config must be a regular file no larger than 64 KiB');text=await readFile(file,'utf8')}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
  const revision=configRevision(schema,text)
  return {file,revision,...(text===undefined?{}:{text})}
}
/**
 * Read saved values; malformed values are explicit errors with defaults offered only for reset.
 * @param home - profile data home.
 * @param name - validated installed plugin name.
 * @param schema - declared configuration schema.
 * @returns Effective values, revision and possible validation failure.
 */
export async function readPluginConfig(home:string,name:string,schema:PluginConfigSchema):Promise<PluginConfigSnapshot> {
  const source=await readSource(home,name,schema);const base=defaults(schema)
  if(source.text===undefined)return{schema,values:base,revision:source.revision}
  try{
    const doc=object(JSON.parse(source.text))
    if(!doc||doc.schemaVersion!==1||Object.keys(doc).some(k=>!['schemaVersion','values'].includes(k)))throw new Error('Invalid plugin configuration document')
    return{schema,values:checkedValues(schema,doc.values,base),revision:source.revision}
  }catch(error){return{schema,values:base,revision:source.revision,error:error instanceof SyntaxError?'Plugin configuration is not valid JSON':error instanceof Error?error.message:'Invalid plugin configuration'}}
}
/**
 * Produce a validated optimistic save plan; callers must atomically persist and verify reloading.
 * @param home - profile data home.
 * @param name - validated installed plugin name.
 * @param schema - declared schema.
 * @param body - revision, patch or explicit reset.
 * @returns Internal persistence plan with rollback bytes.
 */
export async function planPluginConfig(home:string,name:string,schema:PluginConfigSchema,body:Readonly<Record<string,unknown>>):Promise<PluginConfigPlan>{
  const source=await readSource(home,name,schema);const current=await readPluginConfig(home,name,schema)
  if(body.revision!==source.revision||current.revision!==source.revision)throw new Error('Plugin configuration changed; refresh and retry')
  if(current.error!==undefined&&body.reset!==true)throw new Error('Saved configuration is invalid. Explicitly reset to declared defaults.')
  const after=body.reset===true?defaults(schema):checkedValues(schema,body.patch,current.values)
  if(body.reset!==true&&Object.keys(object(body.patch)??{}).length===0)throw new Error('No plugin parameter change requested')
  const text=JSON.stringify({schemaVersion:1,values:after},null,2)+'\n'
  return {file:source.file,revision:source.revision,nextRevision:configRevision(schema,text),...(source.text===undefined?{}:{previous:source.text}),text,before:current.values,after}
}
