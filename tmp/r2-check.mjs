import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const out = 'G:/work/harness/tmp/ui-baseline/';
const real = 'http://127.0.0.1:57411/';
const mock = 'http://127.0.0.1:57412/';
const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const errors = [];
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('pageerror', (e) => errors.push(e.message));
await page.goto(real + '#ee7ac2f6-5428-491f-bcbb-bd6f5fdde254', { waitUntil: 'networkidle' });
await page.waitForTimeout(1000);
console.log('pending:', await page.evaluate(() => ({
  state: document.querySelector('#composer-state').textContent,
  staticHidden: document.querySelector('#permission-static').hidden,
  chips: [...document.querySelectorAll('.composer-left > *')].map((e) => e.className),
  status: document.querySelector('#statusbar').textContent,
  risk: document.querySelector('.approval-risk')?.textContent,
  spine: getComputedStyle(document.querySelector('.thread-track'), '::before').height,
})));
await page.screenshot({ path: out + 'r2-pending-1440.png' });

// empty menu
await page.goto(real, { waitUntil: 'networkidle' });
await page.waitForTimeout(700);
await page.click('#new-run');
await page.waitForTimeout(300);
await page.click('#permission');
await page.waitForTimeout(300);
console.log('menu:', await page.evaluate(() => ({
  bodyClass: document.body.className,
  emptyTop: Math.round(document.querySelector('.empty').getBoundingClientRect().top),
  menuTop: Math.round(document.querySelector('#permission-menu').getBoundingClientRect().top),
  selectedBg: getComputedStyle(document.querySelector('[data-mode="ask"]')).backgroundColor,
})));
await page.screenshot({ path: out + 'r2-empty-menu.png' });
await page.locator('[data-mode="full"]').click();
await page.waitForTimeout(300);
console.log('confirm focus:', await page.evaluate(() => document.activeElement?.id), 'role:', await page.evaluate(() => document.querySelector('#permission-confirm').getAttribute('role')));
await page.screenshot({ path: out + 'r2-confirm.png' });
await page.keyboard.press('Escape');

// narrow theme in drawer
const narrow = await browser.newPage({ viewport: { width: 390, height: 844 } });
await narrow.goto(real, { waitUntil: 'networkidle' });
await narrow.waitForTimeout(700);
await narrow.click('#rail-toggle');
await narrow.waitForTimeout(300);
console.log('narrow tools:', await narrow.evaluate(() => ({
  themeHeader: getComputedStyle(document.querySelector('#theme')).display,
  themeDrawer: document.querySelector('#theme-drawer')?.textContent,
  help: document.querySelector('#help-open-drawer')?.textContent,
})));
await narrow.screenshot({ path: out + 'r2-narrow-drawer.png' });
const before = await narrow.evaluate(() => document.documentElement.dataset.theme);
await narrow.click('#theme-drawer');
await narrow.waitForTimeout(300);
const after = await narrow.evaluate(() => document.documentElement.dataset.theme);
console.log('theme cycle:', before, '->', after, await narrow.evaluate(() => document.querySelector('#theme-drawer').textContent));

// plan labels mock
const plan = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await plan.goto(mock + '#439b8e89-e486-4a5b-bdae-832f37be0285', { waitUntil: 'networkidle' });
await plan.waitForTimeout(700);
await plan.click('#inspect');
await plan.waitForTimeout(700);
console.log('plan:', await plan.evaluate(() => [...document.querySelectorAll('#plan-list li')].map((li) => li.textContent)));
await plan.screenshot({ path: out + 'r2-plan.png' });

console.log('errors:', errors.length ? errors.join(' | ') : 'none');
await browser.close();
