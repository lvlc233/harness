/* Opaque-origin frames: package code cannot access host DOM, cookies or APIs. */
(()=>{
const sessions=new Map(),reported=new Map();
function report(i,status,message=''){if(!i.assetId)return;const key=status+message;if(reported.get(i.assetId)===key)return;reported.set(i.assetId,key);api('/api/component-check',{assetId:i.assetId,state:status,message}).catch(()=>{});}

function validState(value){const raw=JSON.stringify(value);if(!value||Array.isArray(value)||typeof value!=='object'||raw.length>1000000)throw Error('组件状态必须是1MB以内JSON对象');return JSON.parse(raw);}
const bridge=`<script>
addEventListener('message',async e=>{if(e.source!==parent)return;const m=e.data;if(!m||m.kind!=='component-host')return;try{if(m.op==='render'){const output=await window.component.render(m.state,{width:m.width,height:m.height});parent.postMessage({kind:'component-result',id:m.id,output},'*');}else if(m.op==='edit'){document.body.replaceChildren();await window.component.mount(document.body,m.state,next=>parent.postMessage({kind:'component-change',state:next},'*'));parent.postMessage({kind:'component-mounted'},'*');const size=()=>parent.postMessage({kind:'component-editor-size',height:document.body.scrollHeight+20},'*');new ResizeObserver(size).observe(document.body);size();}}catch(err){parent.postMessage({kind:'component-error',id:m.id,error:String(err.message||err)},'*');}});
parent.postMessage({kind:'component-ready',editor:!!window.component?.mount},'*');
<\/script>`;
async function frame(schema,editor,onChange,mountTarget){
 const html=await fetch(pathUrl(schema.runtime)).then(r=>{if(!r.ok)throw Error('组件实现读取失败');return r.text();});
 const f=document.createElement('iframe');f.sandbox='allow-scripts';f.title=editor?'组件组件内容与外观器':'组件渲染';f.referrerPolicy='no-referrer';
 if(editor)f.style.cssText='width:100%;height:310px;border:0;background:white';else f.style.cssText='position:fixed;left:-10000px;width:1px;height:1px;border:0';
 const pending=new Map();let readyResolve,readyReject;const ready=new Promise((res,rej)=>{readyResolve=res;readyReject=rej;});
 const timeout=setTimeout(()=>readyReject(Error('组件初始化超时')),8000);
 const listener=e=>{if(e.source!==f.contentWindow)return;const m=e.data;if(!m)return;if(m.kind==='component-ready'){clearTimeout(timeout);readyResolve(m);}if(m.kind==='component-editor-size'&&editor&&Number.isFinite(m.height)){f.style.height=Math.max(160,Math.min(1600,m.height))+'px';}if(m.kind==='component-change'&&editor){try{onChange(validState(m.state));}catch(err){notify(err.message);}}if(m.kind==='component-result'||m.kind==='component-error'){const task=pending.get(m.id);if(task){pending.delete(m.id);clearTimeout(task.timer);m.kind==='component-error'?task.reject(Error(m.error)):task.resolve(m.output);}else if(m.kind==='component-error')notify('组件编辑器：'+m.error);}};
 addEventListener('message',listener);
 f.srcdoc=`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';"><style>body{margin:8px;font:14px system-ui;color:#263d32}input,button,select,textarea{max-width:100%;box-sizing:border-box;font:inherit}label{line-height:1.7}input,textarea,select{border:1px solid #cbd5c5;border-radius:5px;padding:6px;background:#fbfcf7;color:#263d32}button{border:1px solid #cbd5c5;border-radius:5px;padding:6px 10px;background:#eef2e9;color:#365943}</style>`+html+bridge;
 (mountTarget||document.body).append(f);
 const session={element:f,ready,dispose(){clearTimeout(timeout);removeEventListener('message',listener);for(const t of pending.values()){clearTimeout(t.timer);t.reject(Error('组件已关闭'));}pending.clear();f.remove();},async render(state){await ready;return new Promise((resolve,reject)=>{const id=crypto.randomUUID();const timer=setTimeout(()=>{pending.delete(id);reject(Error('组件渲染超时'));},8000);pending.set(id,{resolve,reject,timer});f.contentWindow.postMessage({kind:'component-host',op:'render',id,state:validState(state),width:schema.width,height:schema.height},'*');});},async edit(state){const info=await ready;if(!info.editor)throw Error('资源包未提供组件内容与外观器');f.contentWindow.postMessage({kind:'component-host',op:'edit',state:validState(state)},'*');}};
 try{await ready;return session;}catch(e){session.dispose();throw e;}
}
// SVG images may carry self-contained fonts; arbitrary CSS remains disallowed.
function validateFontStyle(css){
 const blocks=[...css.matchAll(/@font-face\s*\{([^{}]*)\}/gi)];
 if(!blocks.length||css.replace(/@font-face\s*\{[^{}]*\}/gi,'').trim())throw Error('组件SVG仅支持内嵌字体样式');
 for(const [,body] of blocks){
  const fields=body.trim().replace(/;\s*$/,'').split(/;(?=\s*[a-z-]+\s*:)/i),seen=new Set();
  for(const field of fields){const split=field.indexOf(':'),key=field.slice(0,split).trim().toLowerCase(),value=field.slice(split+1).trim();
   const rules={
    'font-family':/^(?:[a-zA-Z][a-zA-Z0-9 _-]*|'[a-zA-Z][a-zA-Z0-9 _-]*'|"[a-zA-Z][a-zA-Z0-9 _-]*")$/,
    'src':/^url\(\s*(['"]?)data:font\/(?:woff2?|ttf|otf);base64,[a-zA-Z0-9+/=]+\1\s*\)(?:\s*format\(\s*(['"])(?:woff2?|truetype|opentype)\2\s*\))?$/,
    'font-weight':/^(?:normal|bold|[1-9]00)$/,
    'font-style':/^(?:normal|italic|oblique)$/,
    'font-display':/^(?:auto|block|swap|fallback|optional)$/
   };
   if(split<0||seen.has(key)||!rules[key]?.test(value))throw Error('组件SVG含不支持的字体声明');seen.add(key);
  }
  if(!seen.has('font-family')||!seen.has('src'))throw Error('组件SVG字体声明不完整');
 }
}
function runtimeOutput(output){
 if(typeof output==='string')return{image:output,layout:null};
 const l=output?.layout;
 if(typeof output?.image!=='string'||!l||!['width','height'].every(k=>Number.isFinite(l[k])&&l[k]>=1&&l[k]<=16000)||!['anchorX','anchorY'].every(k=>Number.isFinite(l[k])&&l[k]>=0&&l[k]<=1))throw Error('组件动态布局无效');
 return{image:output.image,layout:{width:l.width,height:l.height,anchorX:l.anchorX,anchorY:l.anchorY}};
}
function outputURL(output){
 if(typeof output!=='string'||output.length>25000000)throw Error('组件输出无效或过大');
 if(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(output))return output;
 const doc=new DOMParser().parseFromString(output,'image/svg+xml');if(doc.querySelector('parsererror')||doc.documentElement.localName!=='svg')throw Error('render需返回SVG字符串或PNG data URL');
 for(const n of doc.querySelectorAll('*')){if(['script','foreignObject','animate','set'].includes(n.localName))throw Error('组件SVG包含不支持的动态节点');if(n.localName==='style')validateFontStyle(n.textContent);for(const a of [...n.attributes]){if(a.name.startsWith('on'))throw Error('组件SVG含事件');if(['href','src'].includes(a.localName)&&!a.value.startsWith('#')&&!/^data:image\/(png|jpeg|webp);base64,/.test(a.value))throw Error('组件输出不得引用外部文件');if(/url\(/i.test(a.value)&&!/url\(\s*['"]?#/.test(a.value))throw Error('组件输出含外部样式');}}
 return 'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(output);
}
const activeRenders=new Map();
function trimSessions(){for(const [key,session] of sessions){if(sessions.size<=16)break;if(activeRenders.get(key))continue;sessions.delete(key);session.then(s=>s.dispose()).catch(()=>{});}}
const previousImage=imageFor;imageFor=async function(i){const a=assets.find(a=>a.id===i.assetId),schema=i.capability||a?.editable;if(schema?.renderer!=='package-v1')return previousImage(i);const state=i.parameters||schema.baseline.parameters;const cacheKey=schema.runtime+'\n'+JSON.stringify(state);if(imageCache.has(cacheKey))return imageCache.get(cacheKey);const promise=(async()=>{activeRenders.set(schema.runtime,(activeRenders.get(schema.runtime)||0)+1);let session=sessions.get(schema.runtime);if(!session){session=frame(schema,false);sessions.set(schema.runtime,session);session.catch(()=>{if(sessions.get(schema.runtime)===session)sessions.delete(schema.runtime);});}try{const runtime=await session;const output=await runtime.render(state);const payload=runtimeOutput(output);const image=new Image();image.src=outputURL(payload.image);await image.decode();if(payload.layout&&(Math.abs(image.naturalWidth-payload.layout.width)>1||Math.abs(image.naturalHeight-payload.layout.height)>1))throw Error('组件布局与输出尺寸不一致');image.componentLayout=payload.layout;report(i,'ready');return image;}catch(e){report(i,'error',e.message);throw e;}finally{const count=activeRenders.get(schema.runtime)-1;if(count)activeRenders.set(schema.runtime,count);else activeRenders.delete(schema.runtime);trimSessions();}})();imageCache.set(cacheKey,promise);if(imageCache.size>150)imageCache.delete(imageCache.keys().next().value);try{return await promise;}catch(e){imageCache.delete(cacheKey);throw e;}};
let validated=new Set();setInterval(()=>{for(const a of assets){if(a.editable?.renderer==='package-v1'&&!validated.has(a.id)){validated.add(a.id);imageFor({type:'asset',assetId:a.id,capability:a.editable,parameters:a.editable.baseline.parameters}).catch(()=>{});}}},2500);
let editing=null,editSerial=0;const previousProperties=properties;
properties=function(){if(editing){editing.dispose();editing=null;}const serial=++editSerial;previousProperties();const i=current(),schema=i&&(i.capability||assets.find(a=>a.id===i.assetId)?.editable);if(schema?.renderer!=='package-v1')return;const panel=el('fieldset');panel.id='capabilityProperties';const details=el('details');details.open=true;details.append(el('summary','','组件内容与外观'));const target=el('div');target.textContent='加载组件编辑器…';details.append(target);const reset=el('button','','恢复交付基准');reset.onclick=()=>change(()=>{i.parameters=clone(i.componentBaseline||schema.baseline.parameters);});panel.append(reset,details);$('properties').append(panel);$('textProperties').replaceChildren();
 let gesture=false,timer;target.replaceChildren();frame(schema,true,next=>{if(current()?.id!==i.id||serial!==editSerial)return;if(!gesture){history.push(clone(state));future=[];gesture=true;}i.capability=clone(schema);i.componentBaseline??=clone(schema.baseline.parameters);i.parameters=next;mark();draw();clearTimeout(timer);timer=setTimeout(()=>{gesture=false;renderCards();},350);},target).then(async session=>{if(serial!==editSerial){session.dispose();return;}editing=session;await session.edit(i.parameters||schema.baseline.parameters);}).catch(e=>{if(serial===editSerial)target.textContent=e.message;});
};
})();
