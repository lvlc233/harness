import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const out = 'G:/work/harness/tmp/ui-baseline/';
const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

await page.goto('http://127.0.0.1:57409/', { waitUntil: 'networkidle' });
await page.waitForTimeout(500);

// 工具展开
await page.locator('.tool-head').first().click();
await page.waitForTimeout(300);
await page.screenshot({ path: out + 'v4-tool.png' });

// 审批允许
await page.getByRole('button', { name: '允许一次', exact: true }).first().click();
await page.waitForTimeout(400);
await page.screenshot({ path: out + 'v4-approved.png' });

// 发送
await page.locator('#prompt').fill('接着把轨迹接上事件流。');
await page.locator('#prompt').press('Enter');
await page.waitForTimeout(250);
await page.screenshot({ path: out + 'v4-pending.png' });
await page.waitForTimeout(1100);
await page.screenshot({ path: out + 'v4-replied.png' });

// 失败会话
await page.locator('.run', { hasText: '跑通 M1' }).click();
await page.waitForTimeout(400);
await page.screenshot({ path: out + 'v4-failed.png' });

// 空态
await page.getByRole('button', { name: /新会话/ }).click();
await page.waitForTimeout(400);
await page.screenshot({ path: out + 'v4-empty.png' });

// 窄屏
const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, colorScheme: 'dark' });
await mobile.goto('http://127.0.0.1:57409/', { waitUntil: 'networkidle' });
await mobile.waitForTimeout(500);
await mobile.screenshot({ path: out + 'v4-mobile-2.png' });

console.log(errors.length ? errors.join('\n') : 'no console/page errors');
await browser.close();
