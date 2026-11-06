import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const out = 'G:/work/harness/tmp/ui-baseline/';
const real = 'http://127.0.0.1:57411/';
const mock = 'http://127.0.0.1:57412/';

const created = await fetch(real + 'api/harness/runs', {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({
    workspaceId: 'mock',
    boxId: crypto.randomUUID(),
    prompt: '用终端跑 echo REAL_UI，然后告诉我真实输出。',
    permission: 'ask',
    mode: 'execute',
  }),
}).then((r) => r.json());

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });

const light = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await light.goto(real, { waitUntil: 'networkidle' });
await light.waitForTimeout(900);
await light.click('#new-run');
await light.waitForTimeout(300);
await light.click('#permission');
await light.waitForTimeout(300);
await light.screenshot({ path: out + 'r1-empty-menu-1440.png' });
await light.keyboard.press('Escape');
await light.waitForTimeout(200);

// wait for the real model approval
let pending = false;
for (let i = 0; i < 60; i += 1) {
  const run = await (await fetch(real + 'api/harness/runs/' + created.id)).json();
  if (run.status === 'waiting') { pending = true; break; }
  await new Promise((r) => setTimeout(r, 1500));
}
console.log('real run', created.id, 'pending:', pending);

await light.goto(real + '#' + created.id, { waitUntil: 'networkidle' });
await light.waitForTimeout(900);
await light.screenshot({ path: out + 'r1-pending-1440.png' });
console.log('pending card:', await light.evaluate(() => ({
  badge: document.querySelector('.approval-badge')?.textContent,
  risk: document.querySelector('.approval-risk')?.textContent,
  status: document.querySelector('#statusbar').textContent,
  state: document.querySelector('#composer-state')?.textContent,
})));

const narrow = await browser.newPage({ viewport: { width: 390, height: 844 } });
await narrow.goto(real + '#' + created.id, { waitUntil: 'networkidle' });
await narrow.waitForTimeout(900);
await narrow.screenshot({ path: out + 'r1-pending-390.png' });
await narrow.goto(real, { waitUntil: 'networkidle' });
await narrow.waitForTimeout(600);
await narrow.click('#new-run');
await narrow.waitForTimeout(300);
await narrow.click('#permission');
await narrow.waitForTimeout(300);
await narrow.screenshot({ path: out + 'r1-empty-menu-390.png' });

// completed real run
await light.goto(real + '#754c3689-c708-494f-af87-13780841b78e', { waitUntil: 'networkidle' });
await light.waitForTimeout(900);
await light.screenshot({ path: out + 'r1-done-1440.png' });
console.log('done status:', await light.evaluate(() => document.querySelector('#statusbar').textContent));

// mock plan status
const plan = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await plan.goto(mock + '#439b8e89-e486-4a5b-bdae-832f37be0285', { waitUntil: 'networkidle' });
await plan.waitForTimeout(800);
await plan.click('#inspect');
await plan.waitForTimeout(800);
await plan.screenshot({ path: out + 'r1-plan-1440.png' });
console.log('plan:', await plan.evaluate(() => [...document.querySelectorAll('#plan-list li')].map((li) => li.textContent)));

await browser.close();
