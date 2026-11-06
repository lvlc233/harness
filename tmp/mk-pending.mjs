const body = {
  workspaceId: 'mock',
  boxId: crypto.randomUUID(),
  prompt: '把首页的标题改短一点，然后跑一遍测试确认没坏',
  permission: 'ask',
  mode: 'execute',
};
const res = await fetch('http://127.0.0.1:57411/api/harness/runs', {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify(body),
});
console.log(res.status, await res.text());
