import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const created = await fetch('http://127.0.0.1:57411/api/harness/runs', {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ workspaceId: 'mock', boxId: crypto.randomUUID(), prompt: '检查审批与计划显示', permission: 'ask', mode: 'execute' }),
}).then((r) => r.json());

const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const out = 'G:/work/harness/tmp/ui-baseline/';

// empty + menu light
const light = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await light.goto('http://127.0.0.1:57411/', { waitUntil: 'networkidle' });
await light.waitForTimeout(700);
await light.click('#new-run');
await light.waitForTimeout(300);
await light.click('#permission');
await light.waitForTimeout(300);
await light.screenshot({ path: out + 'final-perm-menu.png' });
await light.locator('[data-mode="full"]').click();
await light.waitForTimeout(300);
await light.screenshot({ path: out + 'final-perm-confirm.png' });
await light.keyboard.press('Escape');
await light.waitForTimeout(300);

// pending + risk
await light.goto('http://127.0.0.1:57411/#' + created.id, { waitUntil: 'networkidle' });
await light.locator('.approval').first().waitFor({ timeout: 15000 });
await light.waitForTimeout(800);
await light.screenshot({ path: out + 'final-approval-risk.png' });

// plan inspector on completed run
await light.goto('http://127.0.0.1:57411/#439b8e89-e486-4a5b-bdae-832f37be0285', { waitUntil: 'networkidle' });
await light.waitForTimeout(800);
await light.click('#inspect');
await light.waitForTimeout(800);
await light.screenshot({ path: out + 'final-plan-status.png' });

// dark narrow menu
const dark = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark' });
const narrow = await dark.newPage();
await narrow.goto('http://127.0.0.1:57411/', { waitUntil: 'networkidle' });
await narrow.waitForTimeout(700);
await narrow.click('#new-run');
await narrow.waitForTimeout(300);
await narrow.click('#permission');
await narrow.waitForTimeout(300);
await narrow.screenshot({ path: out + 'final-narrow-menu.png' });
await narrow.keyboard.press('Escape');
await narrow.waitForTimeout(300);
await narrow.screenshot({ path: out + 'final-narrow-empty.png' });

console.log(JSON.stringify({ created: created.id, status: await light.evaluate(() => document.querySelector('#statusbar').textContent) }));
await browser.close();
