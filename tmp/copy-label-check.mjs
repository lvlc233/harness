import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const created = await fetch('http://127.0.0.1:57411/api/harness/runs', {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ workspaceId: 'mock', boxId: crypto.randomUUID(), prompt: '复制命令反馈检查', permission: 'ask', mode: 'execute' }),
}).then((r) => r.json());

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
const page = await context.newPage();
await page.goto('http://127.0.0.1:57411/#' + created.id, { waitUntil: 'networkidle' });
await page.locator('.approval').first().waitFor({ timeout: 15000 });
await page.waitForTimeout(600);

const button = page.getByRole('button', { name: '复制命令' }).first();
await button.click();
const changed = await page.waitForFunction(() => [...document.querySelectorAll('#pending-actions button, .approval button')].some((b) => b.textContent === '已复制'), null, { timeout: 3000 }).then(() => true).catch(() => false);
console.log('label changed to 已复制:', changed);
console.log('buttons now:', await page.evaluate(() => [...document.querySelectorAll('.approval button')].map((b) => b.textContent)));
console.log('clipboard:', await page.evaluate(() => navigator.clipboard.readText().catch(() => 'denied')));
await page.waitForTimeout(1800);
console.log('after reset:', await page.evaluate(() => [...document.querySelectorAll('.approval button')].map((b) => b.textContent)));
await browser.close();
