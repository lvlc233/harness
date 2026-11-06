import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const out = 'G:/work/harness/tmp/ui-baseline/';
const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(e.message));

await page.goto('http://127.0.0.1:57411/#ea9a55f9-03ae-4697-a985-6095d2eb8f8d', { waitUntil: 'networkidle' });
await page.waitForTimeout(1000);

// 导出
const [download] = await Promise.all([
  page.waitForEvent('download', { timeout: 10000 }).catch(() => null),
  page.getByRole('button', { name: '导出' }).click(),
]);
console.log('download:', download ? download.suggestedFilename() : 'none');

// 续接
await page.locator('#prompt').fill('再跑一次看看');
await page.locator('#prompt').press('Enter');
await page.waitForTimeout(3500);
await page.screenshot({ path: out + 'mock-resume.png' });
console.log('after resume url:', page.url());
console.log(await page.evaluate(() => JSON.stringify({
  title: document.querySelector('#run-title')?.textContent,
  chip: document.querySelector('#run-mode')?.textContent,
  approvals: document.querySelectorAll('.approval').length,
})));
console.log(errors.length ? errors.join('\n') : 'no console/page errors');
await browser.close();
