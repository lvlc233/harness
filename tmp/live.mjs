import { chromium } from "file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs";
const b = await chromium.launch({ executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", headless: true });
const p = await b.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
const errs = [];
p.on("console", m => { if (m.type() === "error") errs.push("console: " + m.text()); });
p.on("pageerror", e => errs.push("pageerror: " + e.message));
await p.goto("http://127.0.0.1:57409/", { waitUntil: "networkidle" });
await p.waitForTimeout(1500);
console.log(errs.length ? errs.join("\n") : "no errors");
console.log(await p.evaluate(() => JSON.stringify({
  runs: document.querySelectorAll(".run").length,
  msgs: document.querySelectorAll(".msg").length,
  tools: document.querySelectorAll(".tool").length,
  title: document.querySelector("#run-title")?.textContent,
  status: document.querySelector("#statusbar")?.textContent,
  error: document.querySelector("#error")?.textContent,
})));
await p.screenshot({ path: "G:/work/harness/tmp/ui-baseline/live-1.png", fullPage: true });
await b.close();
