import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const base = 'http://127.0.0.1:57409/';
const out = 'G:/work/harness/tmp/ui-baseline/';
const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });

for (const [scheme, name] of [['dark', 'gray-dark'], ['light', 'gray-light']]) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: scheme });
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.addStyleTag({ content: 'html { filter: grayscale(1) !important; }' });
  await page.waitForTimeout(400);
  await page.screenshot({ path: out + name + '.png', fullPage: true });
  await page.close();
}

await browser.close();
console.log('saved gray shots');
