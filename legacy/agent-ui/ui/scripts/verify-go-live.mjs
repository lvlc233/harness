import { chromium, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";

// Explicit opt-in: this test spends a small amount of the configured real service quota.
if (process.env.LIVE_GO !== "1")
  throw new Error("Set LIVE_GO=1 to verify the real local Go runtime.");
const browser = await chromium.launch({ headless: true, channel: "chrome" });
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  const runtime = await (
    await context.request.get(
      `${process.env.UI_URL || "http://127.0.0.1:4173/"}api/local-runtime`,
    )
  ).json();
  const errors = [],
    requests = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (request.url().endsWith("/api/go/v1/chat/completions"))
      requests.push(request.postDataJSON());
  });
  await page.goto(process.env.UI_URL || "http://127.0.0.1:4173/");
  await expect
    .poll(() => page.evaluate(() => window.nonlinearHost?.label))
    .toContain("OpenCode Go");
  await page.getByRole("button", { name: "新建主讨论", exact: true }).click();
  await page.getByTitle("重命名讨论", { exact: true }).click();
  await page.getByLabel("讨论名称", { exact: true }).fill("Go 实际连接检查");
  await page.getByRole("button", { name: "保存名称", exact: true }).click();
  const active = page.locator(".scene-window.is-active");
  const prompt = "请用一句中文解释 TypeScript 的类型检查作用，不超过40字。";
  await active
    .getByRole("textbox", { name: "消息输入框", exact: true })
    .fill(prompt);
  await active.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect
    .poll(
      async () => {
        return page.evaluate(() => {
          const data = window.nonlinearUI.getState();
          return data.workspaces
            .flatMap((w) => w.boxes)
            .find((b) => b.title === "Go 实际连接检查")?.status;
        });
      },
      { timeout: 120000 },
    )
    .toBe("idle");
  const result = await page.evaluate(() => {
    const data = window.nonlinearUI.getState();
    return data.workspaces
      .flatMap((w) => w.boxes)
      .find((b) => b.title === "Go 实际连接检查");
  });
  expect(result.messages).toHaveLength(2);
  expect(result.messages[1].content.length).toBeGreaterThan(5);
  expect(result.messages[1].error).toBeFalsy();
  expect(requests).toHaveLength(1);
  expect(requests[0].messages).toEqual([{ role: "user", content: prompt }]);
  expect(requests[0].model).toBe(runtime.models[0]);
  expect(errors).toEqual([]);
  await page.screenshot({
    path: fileURLToPath(
      new URL("../../.impeccable/review/go-live.png", import.meta.url),
    ),
  });
  console.log(
    "PASS: real OpenCode Go response via local runtime; blank conversation sent once, no inherited demo/history; no page errors. Credentials remained in local process.",
  );
  await context.close();
} finally {
  await browser.close();
}
