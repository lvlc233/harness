const id = 'ee7ac2f6-5428-491f-bcbb-bd6f5fdde254';
const run = await (await fetch(`http://127.0.0.1:57411/api/harness/runs/${id}`)).json();
console.log('status', run.status, 'caps', JSON.stringify(run.capabilities), 'steering', JSON.stringify(run.steering ?? null));
const list = await (await fetch(`http://127.0.0.1:57411/api/harness/runs/${id}/steer`)).json();
console.log('steer list', JSON.stringify(list));
