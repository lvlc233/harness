import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const created = { id: '6d5f51ca-7056-4814-a715-3654dfbfa89e' };

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto('http://127.0.0.1:57411/#' + created.id, { waitUntil: 'networkidle' });
await page.locator('.approval').first().waitFor({ timeout: 15000 });
await page.waitForTimeout(700);

await page.keyboard.press('?');
await page.waitForTimeout(400);
console.log('help open:', await page.evaluate(() => document.querySelector('#help').open), 'focus:', await page.evaluate(() => document.activeElement?.id));
await page.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/help-wide.png' });

// A while help is open must not approve
await page.keyboard.press('a');
await page.waitForTimeout(600);
console.log('still pending after A:', await page.evaluate(() => document.querySelector('.approval-badge')?.textContent));

await page.keyboard.press('Escape');
await page.waitForTimeout(300);
console.log('help closed:', await page.evaluate(() => !document.querySelector('#help').open));

await page.keyboard.press('/');
await page.waitForTimeout(300);
console.log('search focused:', await page.evaluate(() => document.activeElement?.id));
await page.keyboard.press('Escape');
await page.waitForTimeout(200);

// rail foot button opens
await page.click('#help-open');
await page.waitForTimeout(300);
console.log('help from button:', await page.evaluate(() => document.querySelector('#help').open));
await page.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/help-wide2.png' });
await page.keyboard.press('Escape');

const narrow = await context.newPage();
await narrow.setViewportSize({ width: 390, height: 844 });
await narrow.goto('http://127.0.0.1:57411/#' + created.id, { waitUntil: 'networkidle' });
await narrow.waitForTimeout(700);
await narrow.keyboard.press('?');
await narrow.waitForTimeout(300);
await narrow.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/help-narrow.png' });
console.log('narrow dialog width:', await narrow.evaluate(() => Math.round(document.querySelector('#help').getBoundingClientRect().width)));
await narrow.keyboard.press('Escape');
await narrow.waitForTimeout(300);
await narrow.keyboard.press('/');
await narrow.waitForTimeout(400);
console.log('narrow search:', await narrow.evaluate(() => ({ open: document.querySelector('.rail').classList.contains('is-open'), focus: document.activeElement?.id })));

console.log('errors:', errors.length ? errors.join(' | ') : 'none');
await browser.close();
