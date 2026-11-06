import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto('http://127.0.0.1:57411/#439b8e89-e486-4a5b-bdae-832f37be0285', { waitUntil: 'networkidle' });
await page.waitForTimeout(1000);

const started = Date.now();
for (let i = 0; i < 20; i += 1) {
  const state = await page.evaluate(() => ({
    error: document.querySelector('#error').hidden ? '' : document.querySelector('#error').textContent,
    title: document.querySelector('#run-title').textContent,
    messages: document.querySelectorAll('.msg').length,
  })).catch((e) => ({ crash: e.message }));
  console.log(`${Math.round((Date.now() - started) / 1000)}s ${JSON.stringify(state)}`);
  await page.waitForTimeout(2000);
}
await page.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/rev-restart.png' });
await browser.close();
