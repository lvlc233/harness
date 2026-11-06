const base = 'http://127.0.0.1:57411/api/harness';
const id = process.argv[2];
const requestId = process.argv[3];
const response = await fetch(`${base}/runs/${id}/respond`, {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ requestId, response: { decision: 'allow-once' } }),
});
console.log('respond', response.status, (await response.text()).slice(0, 300));

for (let i = 0; i < 40; i += 1) {
  await new Promise((r) => setTimeout(r, 2000));
  const run = await (await fetch(`${base}/runs/${id}`)).json();
  if (['completed', 'failed', 'waiting'].includes(run.status) && i > 1) {
    console.log('status', run.status, 'events', (run.events ?? []).length);
    if (run.status !== 'waiting') {
      for (const m of run.transcript ?? []) {
        console.log(m.role, '|', (m.content ?? '').replace(/\s+/g, ' ').slice(0, 300));
      }
      break;
    }
  }
}
