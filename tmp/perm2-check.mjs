import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

await page.goto('http://127.0.0.1:57411/', { waitUntil: 'networkidle' });
await page.waitForTimeout(700);
await page.click('#new-run');
await page.waitForTimeout(300);
await page.click('#permission');
await page.waitForTimeout(200);
await page.locator('[data-mode="full"]').click();
await page.waitForTimeout(200);
await page.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/perm-confirm2.png' });
await page.click('#permission-ok');
await page.waitForTimeout(200);
console.log('chip after full:', await page.evaluate(() => ({
  label: document.querySelector('#permission-label').textContent,
  tag: document.querySelector('.sandbox-tag').textContent,
})));
await page.fill('#prompt', '文件放行模式：只跑 echo 和写文件');
await page.press('#prompt', 'Enter');
await page.waitForTimeout(2500);
console.log('created:', await page.evaluate(() => ({
  chip: document.querySelector('#run-mode').textContent,
  staticLabel: document.querySelector('#permission-static-label').textContent,
  permissionVisible: !document.querySelector('#permission-static').hidden,
})));

// approve the terminal (always asks), then see whether write asks
const allow = page.getByRole('button', { name: '允许一次', exact: true }).first();
if (await allow.count()) {
  await allow.click();
}
await page.waitForTimeout(6500);
console.log('after terminal approve:', await page.evaluate(() => ({
  chip: document.querySelector('#run-mode').textContent,
  approvals: [...document.querySelectorAll('.approval-badge')].map((b) => b.textContent),
  writeCards: document.querySelectorAll('.tool[data-status="failed"]').length,
})));
await page.waitForTimeout(4000);
console.log('later:', await page.evaluate(() => ({
  chip: document.querySelector('#run-mode').textContent,
  approvals: [...document.querySelectorAll('.approval-badge')].map((b) => b.textContent),
  toolStatuses: [...document.querySelectorAll('.tool')].map((t) => t.dataset.status),
})));

await page.click('#inspect');
await page.waitForTimeout(700);
console.log('plan:', await page.evaluate(() => [...document.querySelectorAll('#plan-list li')].map((li) => li.textContent)));
await page.screenshot({ path: 'G:/work/harness/tmp/ui-baseline/plan-status.png' });

console.log('errors:', errors.length ? errors.join(' | ') : 'none');
await browser.close();
