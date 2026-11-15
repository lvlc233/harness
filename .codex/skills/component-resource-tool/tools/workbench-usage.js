(()=>{
if(new URLSearchParams(location.search).has("preview"))return;
const prefix='studio-usage:';let session=sessionStorage.getItem('studio-session');if(!session){session=crypto.randomUUID().replaceAll('-','');sessionStorage.setItem('studio-session',session);}let last='',pending=Promise.resolve();
function record(){const ids=[...new Set([state,...history,...future].flatMap(s=>s.items||[]).map(i=>i.assetId).filter(Boolean))].sort();const data={session,assets:ids,updated:Date.now(),snapshot:state},raw=JSON.stringify(data);try{localStorage.setItem(prefix+session,JSON.stringify({session,assets:ids,updated:data.updated}));}catch(e){notify('无法登记工作台引用，请先保存作品再删除来源。');}if(raw===last)return;last=raw;pending=pending.catch(()=>{}).then(()=>api('/api/workbench-usage',data)).catch(()=>{last='';});}
const before=refresh;refresh=function(){record();return before();};record();setInterval(record,3000);
window.addEventListener('storage',e=>{if(e.key==='studio-library-change')prepare().catch(e=>notify(e.message));});
})();
