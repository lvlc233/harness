// Explicit opt-in: this check invokes a real model through the DSH bridge.
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
if (process.env.LIVE_DSH !== "1")
  throw new Error("Set LIVE_DSH=1 to use real DSH/model quota.");
const marker = `dsh-ui-${randomUUID()}`;
await mkdir(".local/dsh-check", { recursive: true });
await writeFile(
  ".local/dsh-check/probe.txt",
  `Controlled DSH integration fixture.\n${marker}\n`,
  "utf8",
);
const origin = process.env.UI_URL || "http://127.0.0.1:4173/";
const response = await fetch(new URL("/api/dsh/turn", origin), {
  method: "POST",
  headers: { "content-type": "application/json" },
  signal: AbortSignal.timeout(180000),
  body: JSON.stringify({
    workspaceId: "integration-check",
    boxId: "controlled-fixture",
    model: "deepseek-v4.1-flash",
    prompt:
      "只读接入测试：不要读取任何其他项目文件。依次实际调用glob查找ui/.local/dsh-check/*.txt、grep在该目录搜索dsh-ui-、read读取probe.txt。最终只输出文件第二行完整标记。不要写文件或使用终端。",
  }),
});
if (!response.ok || !response.body)
  throw new Error(`DSH HTTP ${response.status}`);
let buffer = "",
  answer = "",
  done = false;
const decoder = new TextDecoder(),
  tools = new Set();
for await (const chunk of response.body) {
  buffer += decoder.decode(chunk, { stream: true });
  let end;
  while ((end = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.type === "text") answer += event.text;
    if (event.type === "activity" && event.status === "done")
      tools.add(event.label.split(" · ")[0]);
    if (event.type === "error") throw new Error(event.message);
    if (event.type === "done") done = true;
  }
}
if (
  !done ||
  !answer.includes(marker) ||
  !["glob", "grep", "read"].every((name) => tools.has(name))
)
  throw new Error(
    "DSH did not return the fixture marker through all required real tools.",
  );
console.log(
  "PASS: real DSH glob + grep + read returned the exact random marker from the controlled local file.",
);
