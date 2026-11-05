// Opt-in end-to-end test. Uses real DSH/model quota and writes only an isolated fixture.
import { chromium, expect } from "@playwright/test";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
if (process.env.LIVE_HARNESS !== "1")
  throw new Error("Set LIVE_HARNESS=1 to run real execution checks.");
const marker = `HARNESS_WRITE_${randomUUID()}`;
const directory = resolve(".local/harness-live", randomUUID());
await mkdir(directory, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: "chrome" });
let ownedRunId = "";
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
    reducedMotion: "reduce",
  });
  await page.goto(process.env.UI_URL || "http://127.0.0.1:4173/");
  await expect
    .poll(() =>
      page.evaluate(() => window.nonlinearHost?.capabilities.workbench),
    )
    .toBe(true);
  await page.evaluate(() => {
    const s = window.nonlinearUI.getState(),
      w = {
        ...s.workspaces[0],
        id: crypto.randomUUID(),
        title: "Harness受控测试",
        boxes: [],
        navigation: undefined,
      };
    const result = window.nonlinearUI.load({
      ...s,
      workspaces: [w],
      activeWorkspaceId: w.id,
      activeBoxId: null,
      visits: [],
      mode: "canvas",
    });
    if (!result.ok) throw new Error(result.error);
  });
  await page.getByRole("button", { name: "项目与运行", exact: true }).click();
  const pane = page.getByRole("complementary", {
    name: "项目与运行",
    exact: true,
  });
  await pane.getByLabel("当前工作区的本地项目").fill(directory);
  await pane.getByRole("button", { name: "打开", exact: true }).click();
  await expect(pane).toContainText("已切换真实项目目录");
  await pane
    .getByRole("button", { name: "关闭项目与运行", exact: true })
    .click();
  const active = page.locator(".scene-window.is-active");
  await active
    .getByRole("textbox", { name: "消息输入框", exact: true })
    .fill(
      `受控集成测试：只在当前目录操作。调用write创建approval-e2e.txt，内容为 ${marker}。若只读拒绝，用sandbox_permissions=workspace-write和justification申请单次批准，再调用read核对。最后调用terminal执行 echo HARNESS_TERMINAL_OK，等用户批准。不要访问其他目录，不安装软件，不运行其他命令。最终说明真实结果。`,
    );
  await active.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const s = window.nonlinearUI.getState();
        return s.workspaces
          .flatMap((w) => w.boxes)
          .flatMap((b) => b.messages)
          .find((m) => m.runId)?.runId;
      }),
    )
    .toBeTruthy();
  ownedRunId = await page.evaluate(() => {
    const s = window.nonlinearUI.getState();
    return s.workspaces
      .flatMap((w) => w.boxes)
      .flatMap((b) => b.messages)
      .find((m) => m.runId)!.runId!;
  });
  let approvals = 0,
    runId = "";
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const allow = active.getByRole("button", {
      name: "仅本次允许",
      exact: true,
    });
    for (let i = 0; i < (await allow.count()); i++) {
      const button = allow.nth(i);
      if (!(await button.isEnabled())) continue;
      const details = await button.evaluate(
        (node) =>
          node.closest(".host-request")?.querySelector("pre")?.textContent ??
          "",
      );
      if (
        !details.includes("approval-e2e.txt") &&
        !details.includes("HARNESS_TERMINAL_OK")
      )
        throw new Error(
          "Unrecognized operation; refusing automatic fixture approval.",
        );
      await button.click();
      approvals++;
      break;
    }
    const state = await page.evaluate(() => {
      const s = window.nonlinearUI.getState(),
        b = s.workspaces
          .flatMap((w) => w.boxes)
          .find((b) => b.id === s.activeBoxId);
      return {
        status: b?.status,
        runId: b?.messages.find((m) => m.runId)?.runId,
      };
    });
    if (state.runId) runId = state.runId;
    if (runId && state.status !== "running") break;
    await new Promise((r) => setTimeout(r, 300));
  }
  if (!runId) throw new Error("No durable run ID");
  const run = await page.evaluate(async (id) => {
    const response = await fetch(`/api/harness/runs/${id}`);
    return response.json();
  }, runId);
  const text = await readFile(resolve(directory, "approval-e2e.txt"), "utf8");
  if (!text.includes(marker) || approvals < 1)
    throw new Error("Real approval/write verification failed");
  const terminal = run.events.some(
    (row: any) =>
      row.event.type === "activity" &&
      row.event.label.startsWith("terminal") &&
      row.event.status === "done" &&
      row.event.detail.includes("HARNESS_TERMINAL_OK"),
  );
  await page.screenshot({
    path: "../.impeccable/review/harness-live-approval.png",
  });
  console.log(
    JSON.stringify({
      runId,
      status: run.status,
      approvals,
      writeVerified: true,
      terminalVerified: terminal,
    }),
  );
  if (!terminal)
    throw new Error(
      "Terminal tool did not return the expected controlled marker.",
    );
  console.log(
    "PASS: production UI -> durable Harness run -> DSH approval -> real file write/read and terminal output.",
  );
} finally {
  if (ownedRunId)
    await fetch(
      new URL(
        `/api/harness/runs/${ownedRunId}/cancel`,
        process.env.UI_URL || "http://127.0.0.1:4173/",
      ),
      { method: "POST" },
    ).catch(() => {});
  await browser.close();
}
