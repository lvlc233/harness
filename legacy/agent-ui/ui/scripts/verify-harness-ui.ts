import { chromium, expect } from "@playwright/test";
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { createHarnessServer } from "./serve-harness";
import type { HostEvent } from "../src/domain/types";

await mkdir(".local/tmp", { recursive: true });
const directory = await mkdtemp(resolve(".local/tmp/harness-ui-"));
const project = resolve(directory, "project");
await mkdir(project);
await writeFile(resolve(project, "readme.md"), "HARNESS_FILE_SEARCH_MARKER\n");
execFileSync("git", ["init", project], { windowsHide: true, stdio: "ignore" });
const { server, runs } = await createHarnessServer(
  {
    executable: "fixture",
    args: [],
    cwd: project,
    env: {},
    provider: "fixture",
    model: "deepseek-v4.1-flash",
    harness: true,
  },
  resolve(directory, "records"),
  (options) => {
    let resolveApproval: (answer: boolean) => void = () => {};
    return {
      async run(_prompt, emit, signal) {
        emit({
          type: "activity",
          label: "write · fixture",
          detail: "result.txt",
          status: "running",
        });
        const allowed = await new Promise<boolean>((resolve, reject) => {
          resolveApproval = resolve;
          signal.addEventListener("abort", () => reject(new Error("stopped")), {
            once: true,
          });
          emit({
            type: "request",
            request: {
              id: "controlled-approval",
              kind: "approval",
              title: "允许写入测试文件？",
              description: "仅作用于临时检查项目",
              command: "write result.txt",
              status: "pending",
            },
          });
        });
        if (!allowed) throw new Error("denied");
        await writeFile(
          resolve(options.cwd, "result.txt"),
          "HARNESS_UI_RESULT",
          "utf8",
        );
        emit({
          type: "activity",
          label: "write · fixture",
          detail: "created result.txt",
          status: "done",
        });
        emit({ type: "text", text: "HARNESS_UI_RESULT" });
        emit({ type: "done" });
      },
      async stop() {},
      async respond(_id, response) {
        resolveApproval(response.decision === "allow-once");
      },
    };
  },
);
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
if (!address || typeof address !== "object") throw new Error("server address");
const browser = await chromium.launch({ headless: true, channel: "chrome" });
try {
  for (const width of [1440, 390]) {
    const context = await browser.newContext({
      viewport: { width, height: 1000 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${address.port}/`);
    await expect
      .poll(() =>
        page.evaluate(() => window.nonlinearHost?.capabilities.workbench),
      )
      .toBe(true);
    if (width < 761)
      await page.getByRole("button", { name: "打开导航", exact: true }).click();
    await page.getByRole("button", { name: "新建主讨论", exact: true }).click();
    const active = page.locator(".scene-window.is-active");
    await active
      .getByRole("textbox", { name: "消息输入框", exact: true })
      .fill("创建文件，检查后台审批与恢复");
    await active.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(active).toContainText("允许写入测试文件？");
    await expect
      .poll(() =>
        page.evaluate(() => {
          const s = JSON.parse(
            localStorage.getItem("nonlinear.conversation.v1") || "{}",
          );
          return s.workspaces
            ?.flatMap((w: any) => w.boxes)
            .some((b: any) => b.messages.some((m: any) => m.runId));
        }),
      )
      .toBe(true);
    // The HTTP reader disappears; the durable job and approval must remain live.
    await page.reload();
    await page.getByRole("button", { name: "项目与运行", exact: true }).click();
    const pane = page.getByRole("complementary", {
      name: "项目与运行",
      exact: true,
    });
    await expect(
      pane.getByRole("button", { name: "readme.md", exact: true }),
    ).toBeVisible();
    await pane.getByRole("button", { name: "readme.md", exact: true }).click();
    await expect(pane.locator("pre")).toContainText(
      "HARNESS_FILE_SEARCH_MARKER",
    );
    await pane
      .getByRole("navigation", { name: "项目面板栏目" })
      .getByRole("button", { name: "运行", exact: false })
      .click();
    await pane
      .locator(".harness-result")
      .filter({ hasText: "等待你确认" })
      .first()
      .click();
    await expect(
      pane.getByRole("button", { name: "仅允许这一次", exact: true }),
    ).toBeVisible();
    await pane
      .getByRole("button", { name: "仅允许这一次", exact: true })
      .click();
    await expect(
      pane.getByRole("button", { name: "同步结果到原会话", exact: true }),
    ).toBeVisible();
    await pane
      .getByRole("button", { name: "同步结果到原会话", exact: true })
      .click();
    await expect(pane).toContainText("已同步到原会话");
    await page.screenshot({
      path: `../.impeccable/review/harness-runs-${width}.png`,
    });
    await pane
      .getByRole("navigation", { name: "项目面板栏目" })
      .getByRole("button", { name: "搜索", exact: true })
      .click();
    await pane
      .getByLabel("搜索项目文件内容", { exact: true })
      .fill("HARNESS_FILE_SEARCH_MARKER");
    await pane
      .locator("form.harness-search")
      .getByRole("button", { name: "搜索", exact: true })
      .click();
    await expect(
      pane.locator(".harness-result").filter({ hasText: "readme.md" }),
    ).toBeVisible();
    await pane
      .getByRole("navigation", { name: "项目面板栏目" })
      .getByRole("button", { name: "变更", exact: true })
      .click();
    await expect(pane).toContainText("result.txt");
    await pane
      .getByRole("button", { name: "关闭项目与运行", exact: true })
      .click();
    await expect(
      page
        .locator(".scene-window.is-active .message-assistant")
        .filter({ hasText: "HARNESS_UI_RESULT" }),
    ).toHaveCount(1);
    expect(errors).toEqual([]);
    console.log(
      `${width}px: files/search/Git, durable run after reload, approval and explicit result sync passed.`,
    );
    await context.close();
  }
  if (
    !(await readFile(resolve(project, "result.txt"), "utf8")).includes(
      "HARNESS_UI_RESULT",
    )
  )
    throw new Error("file write missing");
  console.log(
    "PASS: isolated Harness fixture; no real model or user project modified.",
  );
} finally {
  await browser.close();
  await runs.close();
  server.closeAllConnections();
  server.close();
  assertSafe();
  await rm(directory, { recursive: true, force: true });
}
function assertSafe() {
  if (!directory.startsWith(resolve(".local/tmp") + sep))
    throw new Error("Unsafe cleanup path");
}
