import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const out = 'G:/work/harness/tmp/ui-baseline/';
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
await page.waitForTimeout(300);
const rects = await page.evaluate(() => {
  const empty = document.querySelector('.empty').getBoundingClientRect();
  const menu = document.querySelector('#permission-menu').getBoundingClientRect();
  const chip = document.querySelector('.empty-cases').getBoundingClientRect();
  return { emptyTop: Math.round(empty.top), chipBottom: Math.round(chip.bottom), menuTop: Math.round(menu.top), overlap: chip.bottom > menu.top };
});
console.log(rects);
await page.screenshot({ path: out + 'r2-confirm2.png' });
await page.keyboard.press('Escape');

const narrow = await browser.newPage({ viewport: { width: 390, height: 844 } });
await narrow.goto('http://127.0.0.1:57411/#ee7ac2f6-5428-491f-bcbb-bd6f5fdde254', { waitUntil: 'networkidle' });
await narrow.waitForTimeout(900);
console.log('narrow status:', await narrow.evaluate(() => ({
  title: document.querySelector('#run-title').textContent,
  themeVisible: !!document.querySelector('#theme').offsetParent,
  status: document.querySelector('#statusbar').textContent,
  statusRect: document.querySelector('#statusbar').getBoundingClientRect().toJSON(),
  viewport: window.innerHeight,
})));
await narrow.screenshot({ path: out + 'r2-narrow-closed.png' });
console.log('errors:', errors.length ? errors.join(' | ') : 'none');
await browser.close();
