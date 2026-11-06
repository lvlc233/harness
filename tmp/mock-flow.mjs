import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const url = 'http://127.0.0.1:57411/#ea9a55f9-03ae-4697-a985-6095d2eb8f8d';
const out = 'G:/work/harness/tmp/ui-baseline/';
const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(e.message));

await page.goto(url, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
await page.screenshot({ path: out + 'mock-pending.png' });

await page.getByRole('button', { name: '允许一次', exact: true }).first().click();
await page.waitForTimeout(400);
await page.screenshot({ path: out + 'mock-responded.png' });

await page.waitForTimeout(4000);
await page.screenshot({ path: out + 'mock-done.png' });

console.log(errors.length ? errors.join('\n') : 'no console/page errors');
console.log(await page.evaluate(() => JSON.stringify({
  chip: document.querySelector('#run-mode')?.textContent,
  status: document.querySelector('#statusbar')?.textContent,
  tools: document.querySelectorAll('.tool').length,
  approvals: document.querySelectorAll('.approval').length,
})));
await browser.close();
