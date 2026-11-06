import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto('http://127.0.0.1:57411/', { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
await page.click('#new-run');
await page.waitForTimeout(300);
await page.fill('#prompt', '用终端跑 echo OPENROUTER_OK，然后告诉我真实输出。');
await page.press('#prompt', 'Enter');
await page.waitForTimeout(3000);
console.log('after send:', await page.evaluate(() => ({
  title: document.querySelector('#run-title').textContent,
  chip: document.querySelector('#run-mode').textContent,
  status: document.querySelector('#statusbar').textContent,
  promptHidden: document.querySelector('#prompt').hidden,
})));
// wait for approval card
await page.locator('.approval').first().waitFor({ timeout: 60000 });
await page.waitForTimeout(800);
console.log('approval:', await page.evaluate(() => ({
  chip: document.querySelector('#run-mode').textContent,
  badge: document.querySelector('.approval-badge')?.textContent,
  title: document.querySelector('.approval-title')?.textContent,
  command: document.querySelector('.approval-cmd')?.textContent,
  risk: document.querySelector('.approval-risk')?.textContent,
  status: document.querySelector('#statusbar').textContent,
})));
await page.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/real-approval.png' });
console.log('errors:', errors.length ? errors.join(' | ') : 'none');
await browser.close();
