import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto('http://127.0.0.1:57411/#439b8e89-e486-4a5b-bdae-832f37be0285', { waitUntil: 'networkidle' });
await page.waitForTimeout(700);

const read = () => page.evaluate(() => ({
  theme: document.documentElement.dataset.theme,
  mode: document.documentElement.dataset.themeMode,
  label: document.querySelector('#theme').getAttribute('aria-label'),
  systemIcon: getComputedStyle(document.querySelector('.theme-icon[data-icon="system"]')).display,
  darkIcon: getComputedStyle(document.querySelector('.theme-icon[data-icon="dark"]')).display,
  bg: getComputedStyle(document.body).backgroundColor,
}));

console.log('initial', await read());
await page.click('#theme'); await page.waitForTimeout(200);
console.log('after1', await read());
await page.click('#theme'); await page.waitForTimeout(300);
console.log('after2', await read());
await page.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/theme-dark.png' });

await page.reload({ waitUntil: 'networkidle' }); await page.waitForTimeout(600);
console.log('after reload', await read());
await page.click('#theme'); await page.waitForTimeout(200);
console.log('back to system', await read());
await page.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/theme-light.png' });

const darkContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
const darkPage = await darkContext.newPage();
await darkPage.goto('http://127.0.0.1:57411/#439b8e89-e486-4a5b-bdae-832f37be0285', { waitUntil: 'networkidle' });
await darkPage.waitForTimeout(700);
console.log('system dark', await darkPage.evaluate(() => ({
  theme: document.documentElement.dataset.theme,
  mode: document.documentElement.dataset.themeMode,
  bg: getComputedStyle(document.body).backgroundColor,
})));
await darkPage.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/theme-system-dark.png' });

const narrow = await context.newPage();
await narrow.setViewportSize({ width: 390, height: 844 });
await narrow.goto('http://127.0.0.1:57411/#439b8e89-e486-4a5b-bdae-832f37be0285', { waitUntil: 'networkidle' });
await narrow.waitForTimeout(700);
await narrow.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/theme-narrow.png' });
console.log('narrow header fit:', await narrow.evaluate(() => {
  const head = document.querySelector('.head-row').getBoundingClientRect();
  const buttons = [...document.querySelectorAll('.head-row .head-action')].map((b) => ({ id: b.id, x: Math.round(b.getBoundingClientRect().x), w: Math.round(b.getBoundingClientRect().width), hidden: b.hidden }));
  return { headRight: Math.round(head.right), buttons };
}));

console.log('errors', errors.join(' | '));
await browser.close();
