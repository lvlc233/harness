import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto('http://127.0.0.1:57412/#baac4b23-9429-43ba-8929-33bdfc91a2d9', { waitUntil: 'networkidle' });
await page.waitForTimeout(800);
const copy = page.locator('.md-copy').first();
await copy.focus();
console.log('focused:', await page.evaluate(() => document.activeElement?.dataset?.key));
await page.waitForTimeout(5600);
console.log('after poll:', await page.evaluate(() => document.activeElement?.dataset?.key ?? document.activeElement?.tagName));
// heading levels
console.log('headings:', await page.evaluate(() => [...document.querySelectorAll('.msg h2,.msg h3,.msg h4')].map((h) => h.tagName + ':' + h.textContent)));
// anchor
console.log('link:', await page.evaluate(() => { const a=document.querySelector('.msg a'); return a && { href:a.href, rel:a.rel, target:a.target }; }));
await browser.close();
