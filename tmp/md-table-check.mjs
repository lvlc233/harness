import { readFile } from 'node:fs/promises';
import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const id = (await readFile('G:/work/harness/tmp/md-table-id.txt', 'utf8')).trim();
const out = 'G:/work/harness/tmp/ui-baseline/';
const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const errors = [];
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('pageerror', (e) => errors.push(e.message));
await page.goto(`http://127.0.0.1:57412/#${id}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(900);
console.log('table:', await page.evaluate(() => ({
  rows: document.querySelectorAll('.md-table tbody tr').length,
  headers: [...document.querySelectorAll('.md-table th')].map((h) => h.textContent),
  headings: [...document.querySelectorAll('.msg h2,.msg h3')].map((h) => h.tagName + ':' + h.textContent + ':' + getComputedStyle(h).fontSize),
  copyLabel: getComputedStyle(document.querySelector('.msg-agent .msg-copy-label')).display,
  overflow: document.querySelector('.thread').scrollWidth - document.querySelector('.thread').clientWidth,
})));
await page.screenshot({ path: out + 'md-table-1440.png' });

const narrow = await browser.newPage({ viewport: { width: 390, height: 844 } });
await narrow.goto(`http://127.0.0.1:57412/#${id}`, { waitUntil: 'networkidle' });
await narrow.waitForTimeout(900);
console.log('narrow:', await narrow.evaluate(() => {
  const copy = document.querySelector('.msg-agent .msg-copy');
  const r = copy.getBoundingClientRect();
  return {
    copyLabel: copy.textContent.trim(),
    copyRect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) },
    threadOverflow: document.querySelector('.thread').scrollWidth - document.querySelector('.thread').clientWidth,
    tableScroll: document.querySelector('.md-table-wrap')?.scrollWidth > document.querySelector('.md-table-wrap')?.clientWidth,
  };
}));
await narrow.screenshot({ path: out + 'md-table-390.png' });

// real run narrow copy
const real = await browser.newPage({ viewport: { width: 390, height: 844 } });
await real.goto('http://127.0.0.1:57411/#754c3689-c708-494f-af87-13780841b78e', { waitUntil: 'networkidle' });
await real.waitForTimeout(900);
console.log('real narrow copy:', await real.evaluate(() => {
  const copy = document.querySelector('.msg-agent .msg-copy');
  return copy ? { label: copy.textContent.trim(), pos: getComputedStyle(copy).position } : null;
}));
await real.screenshot({ path: out + 'md-real-390.png' });
console.log('errors:', errors.length ? errors.join(' | ') : 'none');
await browser.close();
