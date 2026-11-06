import { chromium } from "file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs";
const b = await chromium.launch({ executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", headless: true });
const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
await p.goto("http://127.0.0.1:57409/", { waitUntil: "networkidle" });
await p.waitForTimeout(1200);
console.log(await p.evaluate(() => {
  const run = document.querySelector(".run");
  return JSON.stringify({ html: run?.innerHTML, time: run?.querySelector(".run-time")?.textContent });
}));
await b.close();
