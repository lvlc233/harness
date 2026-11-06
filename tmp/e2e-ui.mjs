import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
const page = await context.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(e.message));

const created = await fetch('http://127.0.0.1:57411/api/harness/runs', {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({
    workspaceId: 'mock',
    boxId: crypto.randomUUID(),
    prompt: '跑一次端到端：新建、审批、续接、导出',
    permission: 'ask',
    mode: 'execute',
  }),
}).then((r) => r.json());

await page.goto('http://127.0.0.1:57411/#' + created.id, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);

async function approveAll(wait = 12000) {
  const deadline = Date.now() + wait;
  let count = 0;
  while (Date.now() < deadline) {
    const allow = page.getByRole('button', { name: '允许一次', exact: true }).first();
    if (await allow.count()) {
      await allow.click().catch(() => {});
      count += 1;
      await page.waitForTimeout(900);
      continue;
    }
    const chip = await page.evaluate(() => document.querySelector('#run-mode')?.textContent ?? '');
    if (chip === '已完成' || chip === '出错') break;
    await page.waitForTimeout(400);
  }
  return count;
}

async function waitPhase(text, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const chip = await page.evaluate(() => document.querySelector('#run-mode')?.textContent ?? '');
    if (chip === text) return true;
    await page.waitForTimeout(300);
  }
  return false;
}

console.log('created:', created.id);
console.log('initial chip:', await page.evaluate(() => document.querySelector('#run-mode')?.textContent));
console.log('approvals clicked:', await approveAll());
console.log('completed:', await waitPhase('已完成', 25000));
console.log('approval cards:', await page.evaluate(() => [...document.querySelectorAll('.approval')].map((a) => a.className + '|' + a.querySelector('.approval-title')?.textContent + '|' + a.querySelector('.approval-result')?.textContent)));

// resume
await page.waitForFunction(() => !document.querySelector('#prompt').hidden, null, { timeout: 15000 });
await page.fill('#prompt', '再跑一次，确认续接');
await page.press('#prompt', 'Enter');
await page.waitForTimeout(1500);
console.log('after resume:', await page.evaluate(() => ({
  title: document.querySelector('#run-title')?.textContent,
  chip: document.querySelector('#run-mode')?.textContent,
  promptHidden: document.querySelector('#prompt').hidden,
  focus: document.activeElement?.id,
})));
console.log('resume approvals clicked:', await approveAll());
console.log('resume completed:', await waitPhase('已完成', 25000));

// export
const downloads = [];
page.on('download', (d) => downloads.push(d.suggestedFilename()));
await page.click('#export');
await page.waitForTimeout(700);
console.log('downloads:', downloads);

// stop path on a fresh run
const third = await fetch('http://127.0.0.1:57411/api/harness/runs', {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ workspaceId: 'mock', boxId: crypto.randomUUID(), prompt: '停止路径验证', permission: 'ask', mode: 'execute' }),
}).then((r) => r.json());
await page.goto('http://127.0.0.1:57411/#' + third.id, { waitUntil: 'networkidle' });
await page.waitForTimeout(1500);
await page.click('#send');
await page.waitForTimeout(1200);
console.log('after stop:', await page.evaluate(() => ({
  chip: document.querySelector('#run-mode')?.textContent,
  locked: document.querySelector('#composer').classList.contains('is-locked'),
  focus: document.activeElement?.id,
})));

// narrow
const narrow = await context.newPage();
await narrow.setViewportSize({ width: 390, height: 844 });
await narrow.goto('http://127.0.0.1:57411/#' + created.id, { waitUntil: 'networkidle' });
await narrow.waitForTimeout(900);
await narrow.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/rev-e2e-narrow.png' });
console.log('narrow ok:', await narrow.evaluate(() => ({
  title: document.querySelector('#run-title')?.textContent,
  composerWidth: Math.round(document.querySelector('.composer').getBoundingClientRect().width),
  viewport: window.innerWidth,
})));

console.log('errors:', errors.length ? errors.join(' | ') : 'none');
await browser.close();
