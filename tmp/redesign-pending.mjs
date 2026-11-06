import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const created = await fetch('http://127.0.0.1:57411/api/harness/runs', {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({
    workspaceId: 'mock',
    boxId: crypto.randomUUID(),
    prompt: '用终端跑 echo UI_V2，然后告诉我真实输出。',
    permission: 'ask',
    mode: 'execute',
  }),
}).then((r) => r.json());

for (let i = 0; i < 40; i += 1) {
  const run = await (await fetch('http://127.0.0.1:57411/api/harness/runs/' + created.id)).json();
  if (run.status === 'waiting') break;
  await new Promise((r) => setTimeout(r, 1000));
}

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto('http://127.0.0.1:57411/#' + created.id, { waitUntil: 'networkidle' });
await page.waitForTimeout(900);
await page.screenshot({ path: 'G:/work/harness/tmp/ui-audit/redesign-pending-1440.png' });
const n = await browser.newPage({ viewport: { width: 390, height: 844 } });
await n.goto('http://127.0.0.1:57411/#' + created.id, { waitUntil: 'networkidle' });
await n.waitForTimeout(900);
await n.screenshot({ path: 'G:/work/harness/tmp/ui-audit/redesign-pending-390.png' });
console.log(created.id);
await browser.close();
