// The canvas and per-layer editor share state; no separate configuration mode.
const editorPanel=document.querySelector('.inspector');
const propertyBox=$('properties');
const layerPopup=el('section','layer-popup');layerPopup.hidden=true;layerPopup.setAttribute('aria-label','组件设置');
layerPopup.innerHTML='<div class="popup-title"><strong id="editingTitle"></strong><button id="closeLayer" aria-label="关闭组件设置">×</button></div><div id="itemCommands"></div>';
document.body.append(layerPopup);layerPopup.append(propertyBox);
for(const id of ['raise','lower','duplicate','remove','center'])$('itemCommands').append($(id));
$('closeLayer').onclick=()=>layerPopup.hidden=true;
const oldParts=el('div');oldParts.hidden=true;for(const child of [...editorPanel.children])oldParts.append(child);editorPanel.append(oldParts);
editorPanel.insertAdjacentHTML('beforeend','<div class="panel-heading"><h2>卡牌中的组件 <span id="layerCount">0</span></h2><button id="collapseRight" aria-label="收起图层栏">›</button></div><p class="panel-caption">上层在前 · 缩略图显示实际位置</p><div id="layerCards"></div>');
$('example').hidden=true;
document.querySelector('.library .eyebrow').hidden=true;
document.querySelector('.library h2').textContent='素材';
const leftHeading=document.querySelector('.library h2');const collapseLeft=el('button','collapse-left','‹');collapseLeft.id='collapseLeft';collapseLeft.setAttribute('aria-label','收起素材栏');leftHeading.append(collapseLeft);
const canvasTools=document.querySelector('.canvas-tools');
const reopenLeft=el('button','','素材 ›'),reopenRight=el('button','','‹ 图层');reopenLeft.hidden=reopenRight.hidden=true;reopenLeft.id='reopenLeft';reopenRight.id='reopenRight';canvasTools.prepend(reopenLeft);canvasTools.append(reopenRight);
function side(which,closed){document.body.classList.toggle('closed-'+which,closed);(which==='left'?reopenLeft:reopenRight).hidden=!closed;requestAnimationFrame(fit);}
collapseLeft.onclick=()=>side('left',true);$('collapseRight').onclick=()=>side('right',true);reopenLeft.onclick=()=>side('left',false);reopenRight.onclick=()=>side('right',false);
for(const id of ['width','height']){$(id).type='text';$(id).inputMode='numeric';$(id).setAttribute('aria-label',id==='width'?'画布宽度':'画布高度');}
const dimensions=el('details','dimensions');dimensions.innerHTML='<summary id="sizeSummary"></summary><div class="dimension-fields"><label>规格<select id="sizePresets"><option value="">自定义尺寸</option></select></label><div id="sizeInputs"></div><p>单位：像素。改变画布不缩放已有组件。</p></div>';
const sizeLabel=$('width').parentElement;dimensions.querySelector('#sizeInputs').append(sizeLabel,$('resize'));canvasTools.prepend(dimensions);
const presetRows=[['卡面 / 身份牌 / 技能卡 / 卡背',1024,1536],['拍品 / 角色设定 / 道具',1024,1024],['货币',1830,900],['手机封面',720,546],['网页封面',1200,650],['项目列表图',686,280],['项目头图',400,400]];
for(const[name,w,h]of presetRows)$('sizePresets').add(new Option(`${name} · ${w} × ${h}`,`${w},${h}`));
$('sizePresets').title='文档 / 小拍卖资产生成规则.md · 输出规格';
$('sizePresets').onchange=()=>{if(!$('sizePresets').value)return;const[w,h]=$('sizePresets').value.split(',');$('width').value=w;$('height').value=h;};
const resizeCanvas=$('resize').onclick;$('resize').onclick=()=>{resizeCanvas();if(state.width===+$('width').value&&state.height===+$('height').value)dimensions.open=false;};
// Source names and categories are navigation, not extra actions on every tile.
const sourceSelect=el('select');sourceSelect.id='assetSource';sourceSelect.setAttribute('aria-label','素材来源');sourceSelect.add(new Option('所有来源',''));$('search').after(sourceSelect);
const sourceNames=new Map();
fetch('/api/sources').then(r=>r.json()).then(list=>{for(const s of list)sourceNames.set(s.id,s.name);renderAssets();}).catch(()=>{});
renderAssets=function(){const q=$('search').value.trim().toLowerCase(),category=$('category').value,source=sourceSelect.value;const available=[...new Set([...sourceNames.keys(),...assets.filter(a=>!a.retired).map(a=>a.sourceId).filter(Boolean)])];sourceSelect.replaceChildren(new Option('所有来源',''));for(const id of available)sourceSelect.add(new Option(sourceNames.get(id)||'未命名原图',id));sourceSelect.value=available.includes(source)?source:'';
 const used=new Map();for(const i of state.items)if(i.assetId)used.set(i.assetId,(used.get(i.assetId)||0)+1);
 const box=$('assets');box.replaceChildren();const groups=new Map();for(const a of assets.filter(a=>!a.retired&&!a.hidden&&(!category||a.category===category)&&(!sourceSelect.value||a.sourceId===sourceSelect.value)&&[a.name,a.category,sourceNames.get(a.sourceId)||''].join(' ').toLowerCase().includes(q))){const label=a.category||'未分类';if(!groups.has(label))groups.set(label,[]);groups.get(label).push(a);}
 for(const[name,list]of groups){const group=el('section','asset-family'),title=el('h3','',name+' · '+list.length),grid=el('div','asset-tiles');for(const a of list){const b=el('button','asset');b.setAttribute('aria-label','添加 '+a.name);b.title=a.name+' · 点击按来源位置添加';const thumb=el('div','thumb'),img=el('img');img.src=pathUrl(a.preview);img.alt='';thumb.append(img);b.append(thumb,el('span','',a.name));if(used.has(a.id))b.append(el('small','usage','已用 '+used.get(a.id)));b.onclick=()=>addAsset(a);grid.append(b);}group.append(title,grid);box.append(group);}if(!groups.size)box.append(el('p','panel-caption','没有匹配素材。'));};
sourceSelect.onchange=$('search').oninput=$('category').onchange=()=>renderAssets();
let layerRender=0;
function layerPreview(item,canvas){const snapshot={...clone(state),items:[{...clone(item),visible:true}],transparent:true};const scale=Math.min(100/snapshot.width,120/snapshot.height);return paint(canvas,snapshot,scale).catch(()=>{});}
function selectItem(id){selected=id;refresh();}
function openEditor(anchor){if(!current())return;if(document.body.classList.contains('closed-right'))$('collapseRight').click();editorPanel.append(layerPopup);properties();$('editingTitle').textContent=`${state.items.indexOf(current())+1} · ${current().name}`;layerPopup.hidden=false;editorPanel.scrollTop=0;}

function renderCards(){const box=$('layerCards'),scroll=editorPanel.scrollTop;box.replaceChildren();$('layerCount').textContent=state.items.length;++layerRender;for(const item of [...state.items].reverse()){const n=state.items.indexOf(item)+1,row=el('section','layer-card'+(item.id===selected?' selected':''));row.dataset.itemId=item.id;const thumb=el('button','layer-map');thumb.setAttribute('aria-label','选择第 '+n+' 层 '+item.name);const c=el('canvas');thumb.append(c,el('span','layer-number',String(n).padStart(2,'0')));thumb.onclick=()=>selectItem(item.id);layerPreview(item,c);
 const info=el('div','layer-info'),title=el('button','layer-name',item.name);title.onclick=()=>selectItem(item.id);const meta=el('small','layer-meta');meta.dataset.itemId=item.id;const controls=el('div','layer-mini');const visible=el('input');visible.type='checkbox';visible.checked=item.visible;visible.setAttribute('aria-label','显示 '+item.name);visible.onchange=()=>change(()=>item.visible=visible.checked);const vLabel=el('label','','显示');vLabel.prepend(visible);const settings=el('button','','设置');settings.setAttribute('aria-label','设置 '+item.name);settings.onclick=()=>{const rect=settings.getBoundingClientRect();selectItem(item.id);openEditor({clientX:rect.left-342,clientY:rect.top});};controls.append(vLabel,settings);info.append(title,meta,controls);row.append(thumb,info);box.append(row);}if(!state.items.length)box.append(el('div','layer-empty','从左侧点击素材，组件会按来源位置叠入这里。'));editorPanel.scrollTop=scroll;syncNumbers();}
function syncNumbers(){const i=current();for(const field of document.querySelectorAll('.layer-meta')){const item=state.items.find(x=>x.id===field.dataset.itemId);if(item)field.textContent=`${Math.round(item.w)} × ${Math.round(item.h)} · ${Math.round(item.x)}, ${Math.round(item.y)}`;}if(!i){layerPopup.hidden=true;return;}for(const k of ['x','y','w','h','rotation','opacity']){const input=$('prop-'+k);if(input&&document.activeElement!==input)input.value=Math.round(i[k]*100)/100;}if(!layerPopup.hidden)$('editingTitle').textContent=`${state.items.indexOf(i)+1} · ${i.name}`;}
const standardProperties=properties;properties=function(){standardProperties();const item=current();if(!item)return;for(const k of ['x','y','w','h','rotation','opacity']){const input=$('prop-'+k);let began=false;input.oninput=()=>{if(input.value.trim()==='')return;const v=Number(input.value);if(!Number.isFinite(v)||v<+input.min||v>+input.max)return;if(!began){history.push(clone(state));future=[];began=true;}if($('lockRatio').checked&&['w','h'].includes(k)){const other=k==='w'?'h':'w';item[other]=Math.max(1,Math.min(16000,item[other]*v/item[k]));}item[k]=v;mark();draw();syncNumbers();};input.onchange=()=>{began=false;syncNumbers();renderCards();};input.addEventListener('wheel',e=>e.preventDefault(),{passive:false});}
 for(const [index,input]of [...$('textProperties').querySelectorAll('input')].entries()){let began=false;input.oninput=()=>{if(input.type==='number'&&(!input.value||+input.value<6||+input.value>500))return;if(!began){history.push(clone(state));future=[];began=true;}if(item.type==='asset')item.texts[index]=input.value;else if(input.id==='fontSize')item.fontSize=+input.value;else if(input.type==='color')item.color=input.value;else item.text=input.value;mark();draw();};input.onchange=()=>{began=false;syncNumbers();renderCards();};}
 const restoreButton=el('button','restore-source','恢复来源位置');restoreButton.onclick=()=>{const a=assets.find(a=>a.id===item.assetId),p=a&&sourcePlacement(a);if(p)change(()=>Object.assign(item,p));};restoreButton.disabled=!assets.find(a=>a.id===item.assetId)?.placement;propertyBox.querySelector('.restore-source')?.remove();propertyBox.append(restoreButton);};
const editorRefresh=refresh;refresh=function(){editorRefresh();$('sizeSummary').textContent=`画布 ${state.width} × ${state.height} ▾`;renderCards();renderAssets();syncNumbers();};
// Direct manipulation. One drag or wheel gesture creates one undo entry.
const moveOnCanvas=$('canvas').onpointermove;$('canvas').onpointermove=e=>{moveOnCanvas(e);if(drag?.moved)syncNumbers();};
let wheelTimer,wheelItem=null;
$('canvas').addEventListener('wheel',e=>{const i=current();if(!i)return;e.preventDefault();if(wheelItem!==i.id){history.push(clone(state));future=[];wheelItem=i.id;}const f=e.deltaY<0?1.04:1/1.04,w=Math.max(1,Math.min(16000,i.w*f)),h=Math.max(1,Math.min(16000,i.h*f));i.x+=(i.w-w)/2;i.y+=(i.h-h)/2;i.w=w;i.h=h;mark();draw();syncNumbers();clearTimeout(wheelTimer);wheelTimer=setTimeout(()=>{wheelItem=null;refresh();},220);},{passive:false});
function hitAt(e){const p=point(e);return [...state.items].reverse().find(i=>{if(!i.visible)return false;const dx=p.x-i.x-i.w/2,dy=p.y-i.y-i.h/2,a=-i.rotation*Math.PI/180;return Math.abs(dx*Math.cos(a)-dy*Math.sin(a))<=i.w/2&&Math.abs(dx*Math.sin(a)+dy*Math.cos(a))<=i.h/2;});}
$('canvas').oncontextmenu=e=>{e.preventDefault();const i=hitAt(e);selected=i?.id||null;refresh();if(i)openEditor(e);};
document.addEventListener('keydown',e=>{if(e.key==='Escape')layerPopup.hidden=true;});
document.addEventListener('pointerdown',e=>{if(!layerPopup.hidden&&!layerPopup.contains(e.target)&&!e.target.closest('.layer-mini')&&!e.target.closest('#surface')&&!e.target.closest('.layer-card'))layerPopup.hidden=true;});
// Selection label, not a carpet of labels over the artwork; all layers stay numbered in the sidebar.
const selectionLabel=el('button','selection-label');selectionLabel.title='当前组件设置';$('selection').append(selectionLabel);selectionLabel.onclick=()=>openEditor(selectionLabel);
const basicSelection=selectionBox;selectionBox=function(){basicSelection();if(current())selectionLabel.textContent=`${state.items.indexOf(current())+1} · ${current().name}`;};
const handle=el('button','size-handle');handle.setAttribute('aria-label','拖动缩放当前组件');$('selection').append(handle);let sizing=null;
handle.onpointerdown=e=>{e.preventDefault();e.stopPropagation();if(!current())return;sizing={item:current(),before:clone(state),start:point(e),w:current().w,h:current().h,moved:false};handle.setPointerCapture(e.pointerId);};
handle.onpointermove=e=>{if(!sizing)return;const p=point(e),s=sizing;if(!s.moved){history.push(s.before);future=[];s.moved=true;}const ratio=Math.max(.02,(s.w+p.x-s.start.x)/s.w);s.item.w=Math.min(16000,s.w*ratio);s.item.h=Math.min(16000,s.h*ratio);mark();draw();syncNumbers();};handle.onpointerup=handle.onpointercancel=()=>{if(sizing){sizing=null;refresh();}};
document.querySelector('.stage-bottom>span').textContent='拖动移动 · 滚轮缩放选中层 · 右键设置';
refresh();

const libraryToolbar=el('div','library-toolbar');const library=document.querySelector('.library');for(const node of [...library.children]){if(node.id==='assets')break;libraryToolbar.append(node);}library.prepend(libraryToolbar);

window.addEventListener('focus',()=>prepare().catch(e=>notify(e.message)));
