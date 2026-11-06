import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const created = await fetch('http://127.0.0.1:57411/api/harness/runs', {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ workspaceId: 'mock', boxId: crypto.randomUUID(), prompt: '检查复制与标题提示', permission: 'ask', mode: 'execute' }),
}).then((r) => r.json());

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

await page.goto('http://127.0.0.1:57411/#' + created.id, { waitUntil: 'networkidle' });
await page.locator('.approval').first().waitFor({ timeout: 15000 });
await page.waitForTimeout(800);
console.log('waiting title:', await page.title(), 'chip:', await page.evaluate(() => document.querySelector('#run-mode').textContent));

const copyCommand = page.getByRole('button', { name: '复制命令' }).first();
console.log('copy command count:', await copyCommand.count());
await copyCommand.click();
await page.waitForTimeout(400);
console.log('copy command label:', await copyCommand.textContent());
console.log('clipboard:', await page.evaluate(() => navigator.clipboard.readText().catch(() => 'denied')));
await page.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/copy-pending.png' });

for (let i = 0; i < 6; i += 1) {
  const chip = await page.evaluate(() => document.querySelector('#run-mode')?.textContent);
  if (chip !== '等你审批') break;
  const allow = page.getByRole('button', { name: '允许一次', exact: true }).first();
  if (!(await allow.count())) { await page.waitForTimeout(1500); continue; }
  await allow.click();
  await page.waitForTimeout(5500);
}
await page.waitForFunction(() => document.querySelector('#run-mode')?.textContent === '已完成', null, { timeout: 25000 }).catch(() => {});
await page.waitForTimeout(1200);
console.log('final title:', await page.title(), 'chip:', await page.evaluate(() => document.querySelector('#run-mode').textContent));

const messages = await page.evaluate(() => [...document.querySelectorAll('.msg')].map((m) => m.className + '|' + (m.querySelector('.msg-copy') ? 'copy' : '-')));
console.log('messages:', messages);

const agent = page.locator('.msg-agent').last();
await agent.scrollIntoViewIfNeeded();
await agent.hover();
await page.waitForTimeout(200);
const agentCopy = agent.locator('.msg-copy').first();
console.log('agent copy count:', await agentCopy.count());
await agentCopy.click();
await page.waitForTimeout(400);
console.log('agent copy label:', await agentCopy.getAttribute('aria-label'));
console.log('clipboard:', await page.evaluate(() => navigator.clipboard.readText().catch(() => 'denied')));
await page.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/copy-done.png' });

const narrow = await context.newPage();
await narrow.setViewportSize({ width: 390, height: 844 });
await narrow.goto('http://127.0.0.1:57411/#' + created.id, { waitUntil: 'networkidle' });
await narrow.waitForTimeout(900);
console.log('narrow copy opacity:', await narrow.evaluate(() => {
  const b = document.querySelector('.msg-copy');
  return b ? getComputedStyle(b).opacity : null;
}));
await narrow.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/copy-narrow.png' });

console.log('errors:', errors.length ? errors.join(' | ') : 'none');
await browser.close();
