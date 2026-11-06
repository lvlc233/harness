import { chromium } from "file:///G:/work/support/npm-cache/_npx/31e32ef8478fbf80/node_modules/playwright-core/index.mjs";
const out = "G:/work/harness/tmp/ui-baseline/";
const b = await chromium.launch({ executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", headless: true });
const p = await b.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
const errs = [];
p.on("pageerror", e => errs.push(e.message));
await p.goto("http://127.0.0.1:57411/#3998fd13-e614-47a1-83ad-065de5a43bd4", { waitUntil: "networkidle" });
await p.waitForTimeout(1500);
for (let i = 0; i < 3; i += 1) {
  const pending = await p.locator(".approval .btn-primary").count();
  if (!pending) break;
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
  await p.waitForTimeout(800);
  await p.screenshot({ path: out + "restore-preview.png" });
}
console.log(errs.length ? errs.join("\n") : "no page errors");
console.log(await p.evaluate(() => JSON.stringify({
  status: document.querySelector("#statusbar")?.textContent,
  confirmHidden: document.querySelector("#restore-confirm")?.hidden,
  confirmText: document.querySelector("#restore-text")?.textContent,
})));
await b.close();
