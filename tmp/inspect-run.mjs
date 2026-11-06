const id = process.argv[2] ?? '6adbbc1d-f3dd-446f-b007-2529d491525a';
const res = await fetch(`http://127.0.0.1:57411/api/harness/runs/${id}`);
const run = await res.json();
console.log('status', run.status, 'events', run.eventCount, 'model', run.model);
for (const m of run.transcript ?? []) {
  const text = (m.content ?? '').replace(/\s+/g, ' ').slice(0, 160);
  console.log(m.role, '|', text, m.tool_call_id ? `(tool ${m.tool_call_id})` : '', (m.tool_calls ?? []).map((c) => c.function?.name).join(','));
}
console.log('pending', JSON.stringify(run.pending ?? []).slice(0, 800));
console.log('last events', JSON.stringify((run.events ?? []).slice(-6), null, 1).slice(0, 1500));
