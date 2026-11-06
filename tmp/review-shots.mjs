import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const out = 'G:/work/harness/tmp/ui-baseline/';
const base = 'http://127.0.0.1:57411/';
const pending = '#6227b6ab-022d-42ce-8a6b-431f5c89f9e6';
const done = '#439b8e89-e486-4a5b-bdae-832f37be0285';

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });

async function shot({ name, url, width, height, scheme = 'light', act }) {
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: scheme, deviceScaleFactor: 1 });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForTimeout(900);
  if (act) await act(page);
  await page.waitForTimeout(400);
  await page.screenshot({ path: out + name + '.png' });
  if (errors.length) console.log(name + ' ERRORS: ' + errors.join(' | '));
  await page.close();
}

await shot({ name: 'rev-pending-wide', url: base + pending, width: 1440, height: 900 });
await shot({ name: 'rev-pending-narrow', url: base + pending, width: 390, height: 844 });
await shot({ name: 'rev-done-wide', url: base + done, width: 1440, height: 900 });
await shot({ name: 'rev-done-narrow', url: base + done, width: 390, height: 844 });
await shot({ name: 'rev-dark-pending', url: base + pending, width: 1440, height: 900, scheme: 'dark' });
await shot({
  name: 'rev-inspector',
  url: base + done,
  width: 1440,
  height: 900,
  act: async (page) => { await page.click('#inspect'); await page.waitForTimeout(700); },
});
await shot({
  name: 'rev-empty',
  url: base,
  width: 1440,
  height: 900,
  act: async (page) => { await page.click('#new-run'); await page.waitForTimeout(400); },
});
await shot({
  name: 'rev-trace',
  url: base + done,
  width: 1440,
  height: 900,
  act: async (page) => { await page.click('#tab-trace'); await page.waitForTimeout(400); },
});

await browser.close();
console.log('done');
