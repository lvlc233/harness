import { chromium } from "file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs";
const b = await chromium.launch({ executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", headless: true });
const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
await p.goto("http://127.0.0.1:57409/", { waitUntil: "networkidle" });
await p.waitForTimeout(1000);
console.log(await p.evaluate(() => {
  const item = document.querySelector(".run");
  const t = item.querySelector(".run-time");
  const title = item.querySelector(".run-title");
  const cs = getComputedStyle(t);
  return JSON.stringify({
    run: item.getBoundingClientRect().width,
    title: title.getBoundingClientRect(),
    time: t.getBoundingClientRect(),
    color: cs.color, opacity: cs.opacity, display: cs.display,
  });
}));
await b.close();
