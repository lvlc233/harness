import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const out = 'G:/work/harness/tmp/ui-baseline/';
const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });

for (const [scheme, name] of [['dark', 'v2-empty-dark'], ['light', 'v2-empty-light']]) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: scheme });
  await page.goto('http://127.0.0.1:57409/', { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: /新会话/ }).click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: out + name + '.png' });
  await page.close();
}

await browser.close();
console.log('saved empty states');
