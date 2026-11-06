import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const out = 'G:/work/harness/tmp/ui-baseline/';
const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });

for (const [w, h, name] of [[1440, 900, 'empty-wide.png'], [390, 844, 'empty-narrow.png']]) {
  const page = await browser.newPage({ viewport: { width: w, height: h }, colorScheme: 'light' });
  await page.goto('http://127.0.0.1:57411/', { waitUntil: 'networkidle' });
  await page.waitForTimeout(900);
  await page.getByRole('button', { name: /新会话/ }).click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: out + name });
  await page.close();
}

await browser.close();
console.log('saved empty states');
