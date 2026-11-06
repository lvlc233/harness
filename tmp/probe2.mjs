import { chromium } from "file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs";
const b = await chromium.launch({ executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", headless: true });
const p = await b.newPage();
await p.goto("http://127.0.0.1:57409/", { waitUntil: "networkidle" });
console.log(await p.evaluate(() => JSON.stringify({
  tools: document.querySelectorAll(".tool").length,
  heads: document.querySelectorAll(".tool-head").length,
  first: document.querySelector(".tool")?.innerHTML.slice(0, 120)
})));
await b.close();
