import { chromium } from "file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs";
const out = "G:/work/harness/tmp/ui-baseline/";
const b = await chromium.launch({ executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", headless: true });
const p = await b.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
const errs = [];
p.on("pageerror", e => errs.push(e.message));
await p.goto("http://127.0.0.1:57411/#79aaeedc-d106-429d-9bc2-c4790eca8294", { waitUntil: "networkidle" });
await p.waitForTimeout(1200);
await p.getByRole("button", { name: "信息" }).click();
await p.waitForTimeout(1500);
await p.screenshot({ path: out + "inspector-light.png" });
console.log(errs.length ? errs.join("\n") : "no page errors");
console.log(await p.evaluate(() => JSON.stringify({
  plan: [...document.querySelectorAll("#plan-list li")].map(li => li.textContent),
  usage: [...document.querySelectorAll("#usage-list dt")].map(dt => dt.textContent),
  hidden: document.querySelector("#inspector").hidden,
})));
await b.close();
