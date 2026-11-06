import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(e.message));

await page.goto('http://127.0.0.1:57411/#744b8a9f-4987-4f86-94e3-a13a4a3af3e7', { waitUntil: 'networkidle' });
await page.waitForTimeout(1000);

console.log('locked composer:', await page.evaluate(() => ({
  locked: document.querySelector('#composer').classList.contains('is-locked'),
  state: document.querySelector('#composer-state').hidden ? null : document.querySelector('#composer-state').textContent,
  promptHidden: document.querySelector('#prompt').hidden,
  hintHidden: document.querySelector('#composer-hint').hidden,
  focus: document.activeElement?.id,
})));

// expand a done approval card, wait through a poll, see if it stays open
const doneHead = page.locator('.approval.is-done .approval-head').first();
await doneHead.scrollIntoViewIfNeeded();
await doneHead.click();
await page.waitForTimeout(6200);
console.log('expanded after poll:', await page.evaluate(() => {
  const card = document.querySelector('.approval.is-done');
  const head = card?.querySelector('.approval-head');
  const detail = card?.querySelector('.approval-detail');
  return { expanded: head?.getAttribute('aria-expanded'), detailHidden: detail?.hidden, focus: document.activeElement?.dataset?.key ?? null };
}));

// trace tab then new session
await page.click('#tab-trace');
await page.waitForTimeout(200);
await page.click('#new-run');
await page.waitForTimeout(300);
console.log('new from trace:', await page.evaluate(() => ({
  tabActive: document.querySelector('#tab-thread').classList.contains('is-active'),
  threadVisible: document.querySelector('#pane-thread').classList.contains('is-active'),
  composerVisible: !!document.querySelector('.composer').offsetParent,
  emptyVisible: !!document.querySelector('.empty'),
})));

console.log('errors:', errors.length ? errors.join(' | ') : 'none');
await browser.close();
