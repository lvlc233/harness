import { chromium } from "file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs";
const b = await chromium.launch({ executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", headless: true });
const p = await b.newPage();
p.on("pageerror", e => console.log("ERR", e.stack));
await p.goto("http://127.0.0.1:57409/", { waitUntil: "networkidle" });
console.log(await p.evaluate(() => ["new-run","approval","composer","prompt","elapsed","thread"].map(id => id + ":" + !!document.getElementById(id)).join(" ")));
await b.close();
