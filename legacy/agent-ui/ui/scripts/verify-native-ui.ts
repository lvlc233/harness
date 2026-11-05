import { chromium, expect } from "@playwright/test";
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { createHarnessServer } from "./serve-harness";
import { NativeRuntime } from "./kernel/runtime";
import { workspaceTools } from "./kernel/tools";
import { planTools } from "./kernel/plan";

await mkdir(".local/tmp", { recursive: true });
const directory = await mkdtemp(resolve(".local/tmp/harness-ui-"));
const project = resolve(directory, "project");
await mkdir(project);
await writeFile(resolve(project, "readme.md"), "HARNESS_FILE_SEARCH_MARKER\n");
await writeFile(resolve(project, "result.txt"), "");
execFileSync("git", ["init", project], { windowsHide: true, stdio: "ignore" });
// Adapted from this project's verify-harness-ui.ts; real native loop and project tools.
const { server, runs } = await createHarnessServer(
  {
    cwd: project,
    env: {},
    provider: "native",
    model: "deepseek-v4.1-flash",
    supportsSteering: true,
  },
  resolve(directory, "records"),
  (options, checkpoint) => {
    let round = 0;
    return new NativeRuntime({
      maxSteps: 3,
      checkpoint,
      tools: [
        ...planTools(),
        ...workspaceTools(options.cwd, options.permission ?? "ask"),
      ],
      async generate(messages) {
        round++;
        if (round === 1)
          return {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "ui-plan",
                type: "function",
                function: {
                  name: "update_plan",
                  arguments: JSON.stringify({
                    expectedVersion: 0,
                    steps: [
                      { step: "检查文件并写入结果", status: "in_progress" },
                    ],
                  }),
                },
              },
              {
                id: "ui-read",
                type: "function",
                function: { name: "read", arguments: '{"path":"result.txt"}' },
              },
            ],
          };
        return round === 2
          ? {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  id: "ui-write",
                  type: "function",
                  function: {
                    name: "write",
                    arguments: JSON.stringify({
                      path: "result.txt",
                      text: "HARNESS_UI_RESULT",
                      expected: messages.at(-1)?.content ?? "",
                    }),
                  },
                },
              ],
            }
          : { role: "assistant", content: "HARNESS_UI_RESULT" };
      },
    });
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
    await expect(active).toContainText("允许本次 write 操作？");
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
    await pane
      .getByRole("region", { name: "任务计划" })
      .scrollIntoViewIfNeeded();
    await pane
      .getByRole("region", { name: "任务计划" })
      .screenshot({
        path: `../.impeccable/review/native-harness-plan-${width}.png`,
      });
    await expect(pane.getByRole("region", { name: "任务计划" })).toContainText(
      "检查文件并写入结果",
    );
    await expect(pane.getByRole("region", { name: "任务计划" })).toContainText(
      "进行中",
    );
    await page.screenshot({
      // Plan is projected from the same durable transcript after browser reload.
      path: `../.impeccable/review/native-harness-runs-${width}.png`,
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
      .getByRole("navigation", { name: "项目面板栏目" })
      .getByRole("button", { name: "运行", exact: false })
      .click();
    await pane
      .getByLabel("续接指令", { exact: true })
      .fill("继续核对已有文件，保留原上下文");
    await pane
      .getByRole("button", { name: "从上下文续接", exact: true })
      .click();
    await expect(pane).toContainText("历史操作不会自动重放");
    await expect(pane.getByRole("button", { name: "仅允许这一次", exact: true })).toBeVisible();
    await pane.getByLabel("补充指令", { exact: true }).fill("继续核对现有文件");
    await pane
      .getByRole("button", { name: "发送补充指令", exact: true })
      .click();
    await expect(pane).toContainText("补充指令已排队");
    await pane
      .getByRole("button", { name: "仅允许这一次", exact: true })
      .click();
    await expect(
      pane.getByRole("button", { name: "同步结果到原会话", exact: true }),
    ).toBeVisible();
    const downloadPromise = page.waitForEvent("download");
    await pane
      .getByRole("button", { name: "导出原始运行记录", exact: true })
      .click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(
      /^harness-run-[a-f\d-]+\.json$/,
    );
    await pane
      .getByRole("button", { name: "关闭项目与运行", exact: true })
      .click();
    await expect(
      page
        .locator(
          ".scene-window.is-active .decode-assistant-message .conversation-markdown",
        )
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
