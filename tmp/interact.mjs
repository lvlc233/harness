import { chromium } from 'file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs';

const base = 'http://127.0.0.1:57409/';
const out = 'G:/work/harness/tmp/ui-baseline/';
const browser = await chromium.launch({ executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

await page.goto(base, { waitUntil: 'networkidle' });
await page.waitForTimeout(600);

// 轨迹页签
await page.getByRole('tab', { name: '轨迹' }).click();
await page.waitForTimeout(300);
await page.screenshot({ path: out + 'v2-trace.png' });

// 回对话，展开工具
await page.getByRole('tab', { name: '对话' }).click();
await page.locator('.tool-head').first().click();
await page.waitForTimeout(300);
await page.screenshot({ path: out + 'v2-tool-open.png' });

// 审批允许
await page.getByRole('button', { name: '允许本次' }).click();
await page.waitForTimeout(300);
await page.screenshot({ path: out + 'v2-approved.png' });

// 发送消息
await page.locator('#prompt').fill('接着把轨迹接上事件流。');
await page.locator('#prompt').press('Enter');
await page.waitForTimeout(600);
await page.screenshot({ path: out + 'v2-send.png' });

console.log(errors.length ? errors.join('\n') : 'no console/page errors');
await browser.close();
