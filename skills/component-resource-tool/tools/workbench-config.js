// Configuration and structural editing share the existing state and undo history.
const placementDefaults=new Map();
const modebar=el('div','modebar');
modebar.innerHTML='<span>添加组件 → 选择图层 → 替换或调整，随时混搭</span><button id="saveTemplate">存为模板</button>';
document.querySelector('header').after(modebar);
const panel=el('aside','configuration');
panel.innerHTML='<p class="eyebrow">当前卡牌</p><h2>图层与组合</h2><select id="templateChoice" aria-label="选择模板"><option value="">选择已有组合…</option><option value="example">青蓝角色卡 · 内置示例</option></select><button id="useTemplate">载入组合</button><p class="config-help">左侧添加新层；点击下方缩略图设置当前层。上方图层在前。</p><div id="layerActions" class="row"></div><details id="fineSettings"><summary>当前层 · 精确设置</summary></details><div id="configLayers"></div>';
document.querySelector('main').append(panel);
for(const id of ['raise','lower','duplicate','remove'])$('layerActions').append($(id));
$('fineSettings').append($('nothing'),$('properties'));
document.body.classList.add('unified-workbench');
function renderConfiguration(){const box=$('configLayers');box.replaceChildren();if(!state.items.length){box.append(el('p','config-help','从左侧添加组件，或载入上方组合开始。'));return;}
 for(const item of [...state.items].reverse()){
  const section=el('section','config-layer'+(selected===item.id?' selected':'')),heading=el('label','config-title'),toggle=el('input');toggle.type='checkbox';toggle.checked=item.visible;toggle.setAttribute('aria-label','显示 '+item.name);toggle.onchange=()=>change(()=>item.visible=toggle.checked);heading.append(toggle,el('span','',item.name));section.append(heading);
  const thumb=el('button','layer-preview');thumb.setAttribute('aria-label','设置 '+item.name);
  if(item.type==='asset'){const asset=assets.find(a=>a.id===item.assetId);if(asset){const img=el('img');img.src=pathUrl(asset.preview);img.alt='';thumb.append(img);}}
  else if(item.type==='image'){const img=el('img');img.src=item.image;img.alt='';thumb.append(img);}else thumb.textContent=item.text;
  thumb.onclick=()=>{selected=item.id;refresh();};section.append(thumb);
  if(selected!==item.id){box.append(section);continue;}
  if(!placementDefaults.has(item.id))placementDefaults.set(item.id,{x:item.x,y:item.y,w:item.w,h:item.h,rotation:item.rotation});
  const base=item.defaultPlacement||placementDefaults.get(item.id);
  const controls=el('div','placement-controls');
  const range=(label,value,min,max,update)=>{const l=el('label','config-field',label),output=el('output','',Math.round(value)),input=el('input');Object.assign(input,{type:'range',min:Math.floor(min),max:Math.ceil(max),value,step:1});input.setAttribute('aria-label',label);input.oninput=()=>output.textContent=input.value;input.onchange=()=>change(()=>{item.defaultPlacement={...base};update(+input.value);});l.append(output,input);controls.append(l);};
  range('左右偏移',item.x+item.w/2-base.x-base.w/2,-state.width/2,state.width/2,v=>item.x=base.x+base.w/2-item.w/2+v);
  range('上下偏移',item.y+item.h/2-base.y-base.h/2,-state.height/2,state.height/2,v=>item.y=base.y+base.h/2-item.h/2+v);
  range('大小 %',item.w/base.w*100,20,200,v=>{const cx=item.x+item.w/2,cy=item.y+item.h/2;item.w=base.w*v/100;item.h=base.h*v/100;item.x=cx-item.w/2;item.y=cy-item.h/2;});
  const reset=el('button','','恢复默认位置');reset.onclick=()=>change(()=>Object.assign(item,base));controls.append(reset);section.append(controls);
  const textInput=(label,value,update)=>{const l=el('label','config-field',label),input=el('input');input.value=value;input.maxLength=300;input.onchange=()=>change(()=>update(input.value));l.append(input);section.append(l);};
  if(item.type==='text')textInput('文字内容',item.text,v=>item.text=v);
  if(item.type==='asset'){
   const original=assets.find(a=>a.id===item.assetId),select=el('select');select.setAttribute('aria-label','替换 '+item.name);
   for(const a of assets.filter(a=>a.id===item.assetId||(original&&a.category===original.category)))select.add(new Option(a.name,a.id));select.value=item.assetId;
   select.onchange=()=>{const a=assets.find(a=>a.id===select.value);change(()=>{item.assetId=a.id;item.fitMode='contain';item.assetHashes=a.hashes;item.sourceOrigin=originSnapshot(a);item.texts=[...templates.get(a.id).texts];});};const replacementLabel=el('label','config-field','替换当前层（沿用位置）');replacementLabel.append(select);section.append(replacementLabel);
   (item.texts||[]).forEach((t,k)=>textInput('文字 '+(k+1),t,v=>item.texts[k]=v));
  }
  if(item.type==='image'){
   const l=el('label','button','替换图片'),input=el('input');input.type='file';input.accept='image/png,image/jpeg,image/webp';input.hidden=true;input.onchange=async()=>{const file=input.files[0];if(!file)return;try{if(file.size>20*1024*1024)throw Error('图片需小于20MB');const src=await dataUrl(file),img=new Image();img.src=src;await img.decode();change(()=>item.image=src);}catch(e){notify(e.message);}};l.append(input);section.append(l);
  }
  box.append(section);
 }
}
const baseRefresh=refresh;refresh=function(){for(const i of state.items)if(!placementDefaults.has(i.id))placementDefaults.set(i.id,{x:i.x,y:i.y,w:i.w,h:i.h,rotation:i.rotation});baseRefresh();renderConfiguration();};
async function loadTemplates(){const list=await api('/api/projects');const select=$('templateChoice');while(select.options.length>2)select.remove(2);for(const p of list.filter(p=>p.name.startsWith('模板 · ')))select.add(new Option(p.name.slice(5),p.id));}
$('useTemplate').onclick=async()=>{const id=$('templateChoice').value;if(!id){notify('先选择一个模板');return;}if(id==='example'){$('example').click();return;}if(!confirmDiscard())return;try{const next=await api('/api/projects/'+id);change(()=>{state={...next,id:null,revision:0,name:next.name.replace(/^模板 · /,'')+' · 新卡牌'};selected=null;});notify('已从模板创建新卡牌；保存不会覆盖模板');}catch(e){notify(e.message);}};
$('saveTemplate').onclick=async()=>{if(!state.items.length){notify('先添加组件或载入设计');return;}const name=prompt('模板名称',state.name.replace(/^模板 · /,''));if(!name?.trim())return;try{const snapshot=clone(state);snapshot.id=null;snapshot.revision=0;snapshot.name='模板 · '+name.trim();await api('/api/projects',snapshot);await loadTemplates();notify('模板已保存，可从左侧选择并重复使用');}catch(e){notify(e.message);}};
refresh();requestAnimationFrame(fit);loadTemplates().catch(e=>notify(e.message));
