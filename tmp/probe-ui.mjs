import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto('http://127.0.0.1:57411/#439b8e89-e486-4a5b-bdae-832f37be0285', { waitUntil: 'networkidle' });
await page.waitForTimeout(1000);

const box = (sel) => page.evaluate((s) => {
  const el = document.querySelector(s);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), overflowX: cs.overflowX, margin: cs.margin, maxWidth: cs.maxWidth };
}, sel);

console.log(JSON.stringify({
  thread: await box('.thread'),
  user: await box('.msg-user'),
  agent: await box('.msg-agent'),
  tool: await box('.approval'),
  composer: await box('.composer'),
  rail: await box('.rail'),
  runs: await box('.runs'),
  run: await box('.run'),
  runTitle: await box('.run-title'),
  runTime: await box('.run-time'),
  scroll: await page.evaluate(() => ({
    threadClient: document.querySelector('.thread').clientWidth,
    railScroll: document.querySelector('.rail-scroll').scrollWidth,
    railClient: document.querySelector('.rail-scroll').clientWidth,
    runsW: document.querySelector('.runs').getBoundingClientRect().width,
    runW: document.querySelector('.run').getBoundingClientRect().width,
  })),
}, null, 2));

await browser.close();
