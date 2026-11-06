import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(e.message));

await page.goto('http://127.0.0.1:57411/#744b8a9f-4987-4f86-94e3-a13a4a3af3e7', { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);

const layout = await page.evaluate(() => {
  const run = document.querySelector('.run');
  const railScroll = document.querySelector('.rail-scroll');
  const user = document.querySelector('.msg-user');
  const thread = document.querySelector('.thread');
  const track = document.querySelector('.thread-track');
  const r = (el) => { const b = el.getBoundingClientRect(); return { x: Math.round(b.x), right: Math.round(b.right), w: Math.round(b.width) }; };
  return {
    rail: { scrollW: railScroll.scrollWidth, clientW: railScroll.clientWidth },
    run: r(run),
    runTime: r(document.querySelector('.run-time')),
    user: r(user),
    thread: r(thread),
    track: r(track),
    toolDot: r(document.querySelector('.tool-dot')),
  };
});
console.log('layout', JSON.stringify(layout));

// focus survives polling
await page.locator('[data-key^="deny:"]').focus();
await page.waitForTimeout(5600);
console.log('focus after poll:', await page.evaluate(() => document.activeElement?.dataset?.key ?? document.activeElement?.tagName));

// inspector focus + esc
await page.click('#inspect');
await page.waitForTimeout(500);
console.log('focus in inspector:', await page.evaluate(() => document.activeElement?.id));
await page.keyboard.press('Escape');
await page.waitForTimeout(300);
console.log('inspector hidden:', await page.evaluate(() => document.querySelector('#inspector').hidden), 'focus:', await page.evaluate(() => document.activeElement?.id));

// pending bar copy while approval offscreen
await page.evaluate(() => { document.querySelector('.thread').scrollTop = 0; });
await page.waitForTimeout(400);
console.log('pending bar:', await page.evaluate(() => ({ hidden: document.querySelector('#pending-bar').hidden, text: document.querySelector('#pending-text').textContent })));

// approve
await page.locator('.thread').evaluate((el) => { el.scrollTop = el.scrollHeight; });
await page.waitForTimeout(300);
await page.getByRole('button', { name: '允许一次', exact: true }).first().click();
await page.waitForTimeout(1200);
console.log('after approve:', await page.evaluate(() => ({
  approvals: [...document.querySelectorAll('.approval')].map((el) => ({ cls: el.className, head: el.querySelector('.approval-head')?.textContent, focus: document.activeElement === el.querySelector('.approval-head') })),
  chip: document.querySelector('#run-mode').textContent,
})));

await page.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/rev-approved.png' });

// empty state
const empty = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await empty.goto('http://127.0.0.1:57411/', { waitUntil: 'networkidle' });
await empty.waitForTimeout(700);
await empty.click('#new-run');
await empty.waitForTimeout(300);
console.log('empty:', await empty.evaluate(() => ({
  title: document.querySelector('#run-title').textContent,
  tabsHidden: document.querySelector('#tabs').hidden,
  infoHidden: document.querySelector('#inspect').hidden,
  dotHidden: document.querySelector('#run-dot').hidden,
})));

console.log('errors:', errors.length ? errors.join(' | ') : 'none');
await browser.close();
