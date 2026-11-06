import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const out = 'G:/work/harness/tmp/ui-baseline/';
const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto('http://127.0.0.1:57412/#baac4b23-9429-43ba-8929-33bdfc91a2d9', { waitUntil: 'networkidle' });
await page.waitForTimeout(900);
console.log('markdown:', await page.evaluate(() => ({
  headings: [...document.querySelectorAll('.msg h2')].map((h) => h.textContent),
  lists: document.querySelectorAll('.msg ul li').length,
  codeBlocks: document.querySelectorAll('.md-code').length,
  blockquote: document.querySelector('.msg blockquote')?.textContent,
  link: document.querySelector('.msg a')?.href,
  inlineCode: [...document.querySelectorAll('.msg code')].map((c) => c.textContent),
})));
await page.screenshot({ path: out + 'md-1440.png' });
const copy = page.locator('.md-copy').first();
await copy.click();
await page.waitForTimeout(400);
console.log('code copy:', await copy.textContent(), await page.evaluate(() => navigator.clipboard.readText().catch(() => 'denied')));

const narrow = await browser.newPage({ viewport: { width: 390, height: 844 } });
await narrow.goto('http://127.0.0.1:57412/#baac4b23-9429-43ba-8929-33bdfc91a2d9', { waitUntil: 'networkidle' });
await narrow.waitForTimeout(900);
await narrow.screenshot({ path: out + 'md-390.png' });

const real = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await real.goto('http://127.0.0.1:57411/#754c3689-c708-494f-af87-13780841b78e', { waitUntil: 'networkidle' });
await real.waitForTimeout(900);
console.log('real inline:', await real.evaluate(() => ({
  code: [...document.querySelectorAll('.msg code')].map((c) => c.textContent),
  text: document.querySelector('.msg-agent p')?.textContent,
})));
await real.screenshot({ path: out + 'md-real-1440.png' });

console.log('errors:', errors.length ? errors.join(' | ') : 'none');
await browser.close();
