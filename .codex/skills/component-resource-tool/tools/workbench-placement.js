function sourcePlacement(asset){
 const p=asset?.placement;
 if(!p||!p.bounds||!(p.sourceWidth>0&&p.sourceHeight>0))return null;
 const [x,y,w,h]=p.bounds;
 return {x:x*p.sourceWidth,y:y*p.sourceHeight,w:w*p.sourceWidth,h:h*p.sourceHeight,rotation:0};
}
const fallbackAddAsset=addAsset;
addAsset=function(a){
 const placement=sourcePlacement(a);
 if(!placement){fallbackAddAsset(a);notify('未记录来源位置：已居中添加，可自由摆放。');return;}
 change(()=>{
  const item={...newItem('asset',a.name,placement.x,placement.y,placement.w,placement.h),assetId:a.id,assetHashes:a.hashes,texts:[...templates.get(a.id).texts],defaultPlacement:{...placement},sourceId:a.sourceId,sourceOrder:a.placement.order};
  const next=state.items.findIndex(i=>i.sourceId===a.sourceId&&Number.isFinite(i.sourceOrder)&&i.sourceOrder>a.placement.order);
  if(next>=0)state.items.splice(next,0,item);else if(a.category==='背景')state.items.unshift(item);else state.items.push(item);
  selected=item.id;
 });
 notify('已按来源原始位置与层级添加；可以继续拖动和缩放。');
};
document.querySelector('.library .eyebrow').textContent='点击组件，按来源位置叠入';
if(document.querySelector('.modebar span'))document.querySelector('.modebar span').textContent='保留来源位置与层级 · 添加后可自由调整';
