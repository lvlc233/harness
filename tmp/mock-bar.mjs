import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const out = 'G:/work/harness/tmp/ui-baseline/';
const id = '34d7f233-c0d5-4f95-8868-7c9903923e02';
const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

await page.goto(`http://127.0.0.1:57411/#${id}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);
await page.screenshot({ path: out + 'pending-card.png' });

const state1 = await page.evaluate(() => ({
  barHidden: document.querySelector('#pending-bar')?.hidden,
  approvalTop: document.querySelector('.approval')?.getBoundingClientRect().top,
  toolTop: document.querySelector('.tool')?.getBoundingClientRect().top,
}));

// 把审批卡滚出视口（如果内容不够高，先塞滚动）
await page.evaluate(() => { document.querySelector('#thread').scrollTop = 0; });
await page.waitForTimeout(300);
const state2 = await page.evaluate(() => ({
  barHidden: document.querySelector('#pending-bar')?.hidden,
}));

console.log(JSON.stringify({ state1, state2 }));
console.log(errors.length ? errors.join('\n') : 'no page errors');
await browser.close();
