import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

await page.goto('http://127.0.0.1:57411/', { waitUntil: 'networkidle' });
await page.waitForTimeout(700);
await page.click('#new-run');
await page.waitForTimeout(300);
await page.click('#permission');
await page.waitForTimeout(200);
await page.locator('[data-mode="full"]').click();
await page.waitForTimeout(200);
await page.click('#permission-ok');
await page.waitForTimeout(300);
console.log('full chip:', await page.evaluate(() => ({
  label: document.querySelector('#permission-label').textContent,
  tag: document.querySelector('.sandbox-tag').textContent,
  danger: document.querySelector('#permission').classList.contains('is-danger'),
})));
await page.fill('#prompt', '只跑 echo 验证完全权限');
await page.press('#prompt', 'Enter');
await page.waitForTimeout(2500);
console.log(await page.evaluate(() => ({
  title: document.querySelector('#run-title').textContent,
  chip: document.querySelector('#run-mode').textContent,
  staticLabel: document.querySelector('#permission-static-label').textContent,
  staticHidden: document.querySelector('#permission-static').hidden,
  buttonHidden: document.querySelector('#permission').hidden,
})));
await page.waitForTimeout(6500);
console.log('final:', await page.evaluate(() => ({
  chip: document.querySelector('#run-mode')?.textContent,
  approvals: document.querySelectorAll('.approval').length,
  staticLabel: document.querySelector('#permission-static-label').textContent,
})));
await page.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/permission-full-run.png' });
console.log('errors:', errors.length ? errors.join(' | ') : 'none');
await browser.close();
