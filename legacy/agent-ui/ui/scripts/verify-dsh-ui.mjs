import { chromium, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
const browser = await chromium.launch({ headless: true, channel: "chrome" });
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    reducedMotion: "reduce",
  });
  await context.route("**/api/local-runtime", (route) =>
    route.fulfill({
      json: {
        version: 1,
        provider: "dsh",
        basePath: "/api/dsh",
        mode: "read-search",
        models: ["deepseek-v4.1-flash"],
        cwd: "G:/workspace-fixture",
      },
    }),
  );
  let calls = 0,
    release;
  const stalled = new Promise((resolve) => {
    release = resolve;
  });
  await context.route("**/api/dsh/turn", async (route) => {
    calls++;
    const body = route.request().postDataJSON();
    const transcript = JSON.parse(
      body.prompt.slice(body.prompt.indexOf("\n") + 1),
    );
    expect(
      transcript.filter(
        (message) =>
          message.text ===
          (calls === 1 ? "读取夹具文件" : "读取夹具文件后继续"),
      ),
    ).toHaveLength(1);
    if (calls > 1) {
      await stalled;
      await route.abort().catch(() => {});
      return;
    }
    await route.fulfill({
      contentType: "application/x-ndjson; charset=utf-8",
      body: [
        {
          type: "activity",
          label: "read · fixture-read",
          detail: "G:/workspace-fixture/probe.txt\n本地文件实际调用的展示夹具",
          status: "running",
        },
        {
          type: "activity",
          label: "read · fixture-read",
          detail: "fixture line 1: verified",
          status: "done",
        },
        { type: "text", text: "已读取测试文件：verified。" },
        { type: "done" },
      ]
        .map((event) => JSON.stringify(event) + "\n")
        .join(""),
    });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(process.env.UI_URL || "http://127.0.0.1:4176/");
  await expect
    .poll(() => page.evaluate(() => window.nonlinearHost?.label))
    .toContain("DSH");
  await page.getByRole("button", { name: "新建主讨论", exact: true }).click();
  const active = page.locator(".scene-window.is-active");
  const editor = active.getByRole("textbox", {
    name: "消息输入框",
    exact: true,
  });
  await expect(
    active.getByRole("button", { name: "权限范围", exact: true }),
  ).toHaveText("读取与搜索");
  await expect(
    active.getByRole("button", { name: "权限范围", exact: true }),
  ).toBeDisabled();
  await editor.fill("读取夹具文件");
  await active.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect(active.locator(".message-assistant")).toContainText(
    "已读取测试文件：verified。",
  );
  await active.getByRole("button", { name: /read · fixture-read/ }).click();
  await expect(
    active.locator("pre").filter({ hasText: "fixture line 1: verified" }),
  ).toBeVisible();
  await expect
    .poll(() =>
      active
        .locator("pre")
        .filter({ hasText: "fixture line 1: verified" })
        .evaluate((node) =>
          Number(node.closest("[aria-hidden]")?.style.opacity ?? 1),
        ),
    )
    .toBe(1);
  await page.screenshot({
    path: fileURLToPath(
      new URL("../../.impeccable/review/dsh-tools.png", import.meta.url),
    ),
  });
  await page.evaluate(() => {
    const original = window.nonlinearHost;
    window.nonlinearUI.connect({
      ...original,
      async send(input, emit) {
        emit({
          type: "activity",
          label: "read · stopped-fixture",
          detail: "In progress fixture",
          status: "running",
        });
        return original.send(input, emit);
      },
    });
  });
  await editor.fill("读取夹具文件后继续");
  await active.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect.poll(() => calls).toBe(2);
  await active.getByRole("button", { name: "停止回复", exact: true }).click();
  release();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const s = window.nonlinearUI.getState();
        return s.workspaces
          .flatMap((w) => w.boxes)
          .find((b) => b.id === s.activeBoxId)
          ?.messages.at(-1)?.status;
      }),
    )
    .toBe("stopped");
  await expect
    .poll(() =>
      page.evaluate(() => {
        const s = window.nonlinearUI.getState();
        return s.workspaces
          .flatMap((w) => w.boxes)
          .find((b) => b.id === s.activeBoxId)
          ?.messages.at(-1)
          ?.activity?.some((a) => a.status === "running");
      }),
    )
    .toBe(false);
  await page.getByRole("button", { name: "已连接宿主", exact: true }).click();
  const settings = page.getByRole("dialog");
  await expect(settings).toContainText("DSH · 本地读取与搜索");
  await settings.locator("summary").filter({ hasText: "连接模型服务" }).click();
  await settings
    .getByRole("button", { name: "断开模型连接", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => !!window.nonlinearHost))
    .toBe(false);
  await page.reload();
  await expect
    .poll(() => page.evaluate(() => window.nonlinearHost?.label))
    .toContain("DSH");
  expect(errors).toEqual([]);
  console.log(
    "PASS: DSH discovery, fixed read/search scope, one question per request, tool details, stop, disconnect and refresh. No real model used.",
  );
  await context.close();
} finally {
  await browser.close();
}
