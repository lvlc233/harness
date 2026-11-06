import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const out = 'G:/work/harness/tmp/ui-audit/';
const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });

async function shot(name, width, height, scheme, action) {
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: scheme });
  await page.goto('http://127.0.0.1:57411/', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1000);
  if (action) await action(page);
  await page.screenshot({ path: out + name + '.png', fullPage: false });
  await page.close();
}

await shot('live-1440-light', 1440, 900, 'light');
await shot('live-1440-dark', 1440, 900, 'dark');
await shot('live-390', 390, 844, 'light');
await shot('live-empty-1440', 1440, 900, 'light', async (page) => {
  await page.click('#new-run');
  await page.waitForTimeout(400);
});
await shot('live-empty-390', 390, 844, 'light', async (page) => {
  await page.click('#new-run');
  await page.waitForTimeout(400);
});
await browser.close();
console.log('done');
