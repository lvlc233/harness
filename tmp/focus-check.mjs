import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });

const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto('http://127.0.0.1:57411/#439b8e89-e486-4a5b-bdae-832f37be0285', { waitUntil: 'networkidle' });
await page.waitForTimeout(700);
await page.fill('#prompt', '再跑一次，确认焦点回到输入框');
await page.press('#prompt', 'Enter');
await page.waitForTimeout(600);
console.log('after send focus:', await page.evaluate(() => document.activeElement?.id));
await page.waitForFunction(() => document.querySelector('#run-mode')?.textContent === '已完成', null, { timeout: 15000 }).catch(() => {});
await page.waitForTimeout(800);
console.log('after complete:', await page.evaluate(() => ({ chip: document.querySelector('#run-mode').textContent, focus: document.activeElement?.id, locked: document.querySelector('#composer').classList.contains('is-locked') })));

// pending bar keys
const bar = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await bar.goto('http://127.0.0.1:57411/#68595e17-bad5-4663-9cec-31259e649ec1', { waitUntil: 'networkidle' });
await bar.waitForTimeout(900);
console.log('bar keys:', await bar.evaluate(() => [...document.querySelectorAll('#pending-actions button')].map((b) => b.dataset.key)));

// inspector
const insp = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await insp.goto('http://127.0.0.1:57411/#439b8e89-e486-4a5b-bdae-832f37be0285', { waitUntil: 'networkidle' });
await insp.waitForTimeout(700);
await insp.click('#inspect');
await insp.waitForTimeout(700);
await insp.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/inspector-v3.png' });
console.log('inspector colors:', await insp.evaluate(() => ({
  title: getComputedStyle(document.querySelector('.inspector-head h2')).color,
  section: getComputedStyle(document.querySelector('.inspector-block h3')).color,
  undo: getComputedStyle(document.querySelector('.checkpoint-list .link-btn')).color,
})));

console.log('errors:', errors.length ? errors.join(' | ') : 'none');
await browser.close();
