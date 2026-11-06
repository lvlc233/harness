import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto('http://127.0.0.1:57411/#439b8e89-e486-4a5b-bdae-832f37be0285', { waitUntil: 'networkidle' });
await page.waitForTimeout(700);
await page.click('#tab-trace');
await page.waitForTimeout(300);
await page.locator('[data-kind="tool"] .trace-head').first().click();
await page.waitForTimeout(300);
console.log('detail:', await page.evaluate(() => {
  const d = document.querySelector('.trace-detail:not([hidden])');
  return d ? d.textContent.slice(0, 400) : null;
}));
await page.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/trace-open.png' });
await page.waitForTimeout(5600);
console.log('after poll:', await page.evaluate(() => ({
  open: document.querySelectorAll('.trace-detail:not([hidden])').length,
  expanded: document.querySelectorAll('.trace-head[aria-expanded=true]').length,
})));

const narrow = await browser.newPage({ viewport: { width: 390, height: 844 } });
await narrow.goto('http://127.0.0.1:57411/#439b8e89-e486-4a5b-bdae-832f37be0285', { waitUntil: 'networkidle' });
await narrow.waitForTimeout(700);
await narrow.click('#tab-trace');
await narrow.waitForTimeout(300);
await narrow.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/trace-narrow.png' });
console.log('narrow overflow:', await narrow.evaluate(() => ({
  scrollW: document.querySelector('#trace').scrollWidth,
  clientW: document.querySelector('#trace').clientWidth,
})));

console.log('errors:', errors.length ? errors.join(' | ') : 'none');
await browser.close();
