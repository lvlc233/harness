import { chromium } from "file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs";
const out = "G:/work/harness/tmp/ui-baseline/";
const b = await chromium.launch({ executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", headless: true });
const p = await b.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
const errs = [];
p.on("pageerror", e => errs.push(e.message));
await p.goto("http://127.0.0.1:57411/#75cdd68c-71c8-4e86-95bb-795b506823ab", { waitUntil: "networkidle" });
await p.waitForTimeout(1200);
await p.keyboard.press("a");
await p.waitForTimeout(3500);
await p.getByRole("button", { name: "信息" }).click();
await p.waitForTimeout(1200);
await p.getByRole("button", { name: "生成只读链接" }).click();
await p.waitForTimeout(1200);
await p.screenshot({ path: out + "share.png" });
console.log(errs.length ? errs.join("\n") : "no page errors");
console.log(await p.evaluate(() => JSON.stringify({
  link: document.querySelector("#share-link")?.textContent,
  hidden: document.querySelector("#share-link")?.hidden,
  facts: [...document.querySelectorAll("#run-facts dt")].map(d => d.textContent),
})));
await b.close();
