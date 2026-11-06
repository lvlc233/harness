import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });

const panel = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
panel.on('pageerror', (e) => errors.push(e.message));
await panel.goto('http://127.0.0.1:57411/#439b8e89-e486-4a5b-bdae-832f37be0285', { waitUntil: 'networkidle' });
await panel.waitForTimeout(700);
await panel.click('#inspect');
await panel.waitForTimeout(700);
console.log('facts:', await panel.evaluate(() => [...document.querySelectorAll('#run-facts dt')].map((dt) => dt.textContent + '=' + dt.nextElementSibling.textContent)));
console.log('mono dir:', await panel.evaluate(() => getComputedStyle([...document.querySelectorAll('#run-facts dd')][4]).fontFamily));
console.log('block heights:', await panel.evaluate(() => [...document.querySelectorAll('.inspector-block')].map((b) => Math.round(b.getBoundingClientRect().height))));
await panel.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/inspector-v2.png' });

const live = await browser.newPage({ viewport: { width: 1440, height: 900 } });
live.on('pageerror', (e) => errors.push(e.message));
await live.goto('http://127.0.0.1:57411/#68595e17-bad5-4663-9cec-31259e649ec1', { waitUntil: 'networkidle' });
await live.waitForTimeout(900);
console.log('announcer initial:', JSON.stringify(await live.evaluate(() => document.querySelector('#announcer').textContent)));
await live.getByRole('button', { name: '允许一次', exact: true }).first().click();
await live.waitForTimeout(1200);
console.log('announcer after allow:', JSON.stringify(await live.evaluate(() => document.querySelector('#announcer').textContent)));
await live.waitForTimeout(2500);
console.log('announcer later:', JSON.stringify(await live.evaluate(() => document.querySelector('#announcer').textContent)), await live.evaluate(() => document.querySelector('#run-mode').textContent));

console.log('errors:', errors.length ? errors.join(' | ') : 'none');
await browser.close();
