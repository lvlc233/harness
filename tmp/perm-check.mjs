import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto('http://127.0.0.1:57411/', { waitUntil: 'networkidle' });
await page.waitForTimeout(700);
await page.click('#new-run');
await page.waitForTimeout(300);
console.log('empty chip:', await page.evaluate(() => ({
  label: document.querySelector('#permission-label').textContent,
  tag: document.querySelector('.sandbox-tag').textContent,
  staticHidden: document.querySelector('#permission-static').hidden,
  buttonHidden: document.querySelector('#permission').hidden,
  aria: document.querySelector('#permission').getAttribute('aria-haspopup'),
})));

await page.click('#permission');
await page.waitForTimeout(300);
console.log('menu open:', await page.evaluate(() => ({
  hidden: document.querySelector('#permission-menu').hidden,
  expanded: document.querySelector('#permission').getAttribute('aria-expanded'),
  focus: document.activeElement?.textContent?.trim().slice(0, 8),
  rect: Math.round(document.querySelector('#permission-menu').getBoundingClientRect().height),
})));
await page.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/perm-menu-light.png' });

await page.locator('[data-mode="full"]').click();
await page.waitForTimeout(300);
console.log('confirm visible:', await page.evaluate(() => !document.querySelector('#permission-confirm').hidden), 'focus:', await page.evaluate(() => document.activeElement?.id));
await page.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/perm-confirm.png' });

await page.click('#permission-cancel');
await page.waitForTimeout(200);
console.log('after cancel:', await page.evaluate(() => ({ confirm: !document.querySelector('#permission-confirm').hidden, label: document.querySelector('#permission-label').textContent })));

await page.locator('[data-mode="full"]').click();
await page.waitForTimeout(200);
await page.click('#permission-ok');
await page.waitForTimeout(300);
console.log('after full:', await page.evaluate(() => ({
  label: document.querySelector('#permission-label').textContent,
  danger: document.querySelector('#permission').classList.contains('is-danger'),
  menuHidden: document.querySelector('#permission-menu').hidden,
  focus: document.activeElement?.id,
})));

// Esc closes menu
await page.click('#permission'); await page.waitForTimeout(200);
await page.keyboard.press('Escape'); await page.waitForTimeout(200);
console.log('esc closed:', await page.evaluate(() => document.querySelector('#permission-menu').hidden));

// dark narrow
const dark = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark' });
const narrow = await dark.newPage();
await narrow.goto('http://127.0.0.1:57411/', { waitUntil: 'networkidle' });
await narrow.waitForTimeout(700);
await narrow.click('#new-run');
await narrow.waitForTimeout(300);
await narrow.click('#permission');
await narrow.waitForTimeout(300);
await narrow.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/perm-menu-narrow.png' });
console.log('narrow menu rect:', await narrow.evaluate(() => {
  const r = document.querySelector('#permission-menu').getBoundingClientRect();
  return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) };
}));

console.log('errors:', errors.length ? errors.join(' | ') : 'none');
await browser.close();
