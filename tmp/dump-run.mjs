import { readFile } from 'node:fs/promises';
const run = JSON.parse(await readFile('.local/ui-mock/runs/439b8e89-e486-4a5b-bdae-832f37be0285.json', 'utf8'));
console.log('--- transcript ---');
for (const m of run.transcript) {
  console.log(JSON.stringify({
    role: m.role,
    text: (m.content ?? '').slice(0, 60),
    toolCallId: m.tool_call_id,
    calls: (m.tool_calls ?? []).map((c) => `${c.id}:${c.function?.name}`),
  }));
}
console.log('--- events ---');
for (const [i, row] of run.events.entries()) {
  const e = row.event ?? row;
  console.log(JSON.stringify({
    i, type: e.type, label: e.label, activity: e.activity,
    req: e.request && { id: e.request.id, title: e.request.title, status: e.request.status, decision: e.request.decision, callId: e.request.callId, tool: e.request.tool },
  }));
}
