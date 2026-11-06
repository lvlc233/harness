import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto('http://127.0.0.1:57411/#439b8e89-e486-4a5b-bdae-832f37be0285', { waitUntil: 'networkidle' });
await page.waitForTimeout(800);
await page.click('#inspect');
await page.waitForTimeout(900);

const info = await page.evaluate(() => {
  const r = (el) => { const b = el.getBoundingClientRect(); return { x: Math.round(b.x), right: Math.round(b.right), w: Math.round(b.width) }; };
  const panel = document.querySelector('#inspector');
  const dd = [...document.querySelectorAll('#run-facts dd')];
  const stage = document.querySelector('.stage');
  const thread = document.querySelector('.thread');
  const composer = document.querySelector('.composer');
  const approval = document.querySelector('.approval');
  return {
    panel: r(panel),
    stage: r(stage),
    stagePadRight: getComputedStyle(stage).paddingRight,
    thread: r(thread),
    threadScrollW: thread.scrollWidth,
    composer: r(composer),
    approval: approval ? r(approval) : null,
    facts: dd.map((el) => ({ text: el.textContent, ...r(el), scrollW: el.scrollWidth })),
    live: document.querySelector('#thread')?.getAttribute('aria-live'),
    inspectHiddenWhenNoRun: (() => { return null; })(),
  };
});
console.log(JSON.stringify(info, null, 2));

// empty state header buttons
const page2 = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page2.goto('http://127.0.0.1:57411/', { waitUntil: 'networkidle' });
await page2.waitForTimeout(600);
await page2.click('#new-run');
await page2.waitForTimeout(300);
console.log(JSON.stringify(await page2.evaluate(() => ({
  infoHidden: document.querySelector('#inspect').hidden,
  infoDisplay: getComputedStyle(document.querySelector('#inspect')).display,
  exportHidden: document.querySelector('#export').hidden,
  statusText: document.querySelector('#statusbar').textContent,
})), null, 2));

await browser.close();
