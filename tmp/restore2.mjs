import { chromium } from "file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs";
const out = "G:/work/harness/tmp/ui-baseline/";
const b = await chromium.launch({ executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", headless: true });
const p = await b.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
const errs = [];
p.on("pageerror", e => errs.push(e.message));
await p.goto("http://127.0.0.1:57411/#439b8e89-e486-4a5b-bdae-832f37be0285", { waitUntil: "networkidle" });
await p.waitForTimeout(1500);
for (let i = 0; i < 4; i += 1) {
  const pending = await p.locator(".approval .btn-primary").count();
  if (!pending) { await p.waitForTimeout(2500); continue; }
  await p.locator(".approval .btn-primary").first().click();
  await p.waitForTimeout(3500);
}
await p.getByRole("button", { name: "信息" }).click();
await p.waitForTimeout(1500);
await p.screenshot({ path: out + "checkpoint.png" });
const entries = await p.locator("#checkpoint-list li").count();
console.log("checkpoints:", entries);
if (entries) {
  await p.locator("#checkpoint-list .link-btn").first().click();
  await p.waitForTimeout(900);
  await p.screenshot({ path: out + "restore-preview.png" });
  await p.locator("#restore-yes").click();
  await p.waitForTimeout(1500);
  await p.screenshot({ path: out + "restore-applied.png" });
}
console.log(errs.length ? errs.join("\n") : "no page errors");
console.log(await p.evaluate(() => JSON.stringify({ confirmHidden: document.querySelector("#restore-confirm")?.hidden })));
await b.close();
