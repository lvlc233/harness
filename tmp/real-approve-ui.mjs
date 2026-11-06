import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto('http://127.0.0.1:57411/#754c3689-c708-494f-af87-13780841b78e', { waitUntil: 'networkidle' });
await page.waitForTimeout(800);
await page.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/real-pending-fixed.png' });
console.log('state ring:', await page.evaluate(() => getComputedStyle(document.querySelector('#composer-state')).outlineStyle));

await page.getByRole('button', { name: '允许一次', exact: true }).first().click();
const done = await page.waitForFunction(() => document.querySelector('#run-mode')?.textContent === '已完成', null, { timeout: 60000 }).then(() => true).catch(() => false);
await page.waitForTimeout(1500);
console.log('completed:', done, await page.evaluate(() => ({
  chip: document.querySelector('#run-mode').textContent,
  status: document.querySelector('#statusbar').textContent,
  messages: [...document.querySelectorAll('.msg')].map((m) => m.className + '|' + m.textContent.replace(/\s+/g, ' ').slice(0, 100)),
  approvals: [...document.querySelectorAll('.approval-result')].map((r) => r.textContent),
})));
await page.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/real-completed.png' });
console.log('errors:', errors.length ? errors.join(' | ') : 'none');
await browser.close();
