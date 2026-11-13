import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createNativeServer } from "../scripts/serve-native";

const root = resolve("tmp/e2e-project");
const storage = resolve("tmp/e2e-storage");
await rm(root, { recursive: true, force: true });
await rm(storage, { recursive: true, force: true });
await rm(storage + ".lock", { recursive: true, force: true });
await mkdir(root, { recursive: true });
await writeFile(resolve(root, "README.md"), "# Fixture\n\nA tiny project used by the Harness web acceptance run.\n");
execFileSync("git", ["init", "-q"], { cwd: root });
execFileSync("git", ["add", "."], { cwd: root });
execFileSync("git", ["-c", "user.name=Harness", "-c", "user.email=harness@example.invalid", "commit", "-q", "-m", "fixture"], { cwd: root });

let calls = 0;
let callSeq = 0;
const provider = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const input = JSON.parse(body || "{}");
  const messages = (input.messages ?? []) as { role: string; content?: string; tool_call_id?: string }[];
  const lastUser = [...messages].reverse().find((message) => message.role === "user")?.content ?? "";
  const lastRole = messages.at(-1)?.role;
  const lastContent = messages.at(-1)?.content ?? "";
  calls++;
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  const send = (frame: unknown) => res.write(`data: ${JSON.stringify(frame)}\n\n`);
  if (lastRole === "tool") {
    const content = lastContent.includes("MOCK_OK") || lastContent.includes("hello from fixture")
      ? "这一步已经完成，结果写在记录里。"
      : "我收到了工具结果，这一轮结束。";
    send({ choices: [{ delta: { role: "assistant", content } }] });
    send({ choices: [{ delta: {}, finish_reason: "stop" }] });
    send({ choices: [], usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 } });
  } else if (/继续|完成|下一步/.test(lastUser) && !/写|文件|hello/.test(lastUser)) {
    send({ choices: [{ delta: { role: "assistant", content: "好，我接着上一步继续。" }, finish_reason: "stop" }] });
    send({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } });
  } else {
    const wantsFile = /写|文件|hello/.test(lastUser);
    const wantsJob = /后台/.test(lastUser);
    const tool = wantsJob
      ? { name: "start_job", arguments: JSON.stringify({ command: "echo JOB_OK" }) }
      : wantsFile
        ? { name: "write", arguments: JSON.stringify({ path: "hello.txt", text: "hello from fixture\n" }) }
        : { name: "terminal", arguments: JSON.stringify({ command: "echo MOCK_OK" }) };
    send({ choices: [{ delta: { role: "assistant", content: wantsJob ? "我在后台跑一下。" : wantsFile ? "我先写一个文件。" : "我先检查一下终端。" } }] });
    send({
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, id: `call-${++callSeq}`, type: "function", function: tool }],
          },
          finish_reason: "tool_calls",
        },
      ],
    });
    send({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 } });
  }
  res.end("data: [DONE]\n\n");
});
provider.listen(0, "127.0.0.1");
await once(provider, "listening");
const providerPort = (provider.address() as { port: number }).port;

const config = {
  cwd: root,
  storage,
  port: 0,
  maxSteps: 6,
  maxTokens: 2000,
  timeoutMs: 15000,
  model: "fixture-model",
  baseUrl: `http://127.0.0.1:${providerPort}/v1`,
  apiKey: "fixture",
  modelProtocol: "chat-completions" as const,
  maxConcurrentRuns: 2,
  maxQueuedRuns: 10,
  maxContextChars: 100000,
  compactKeepTurns: 2,
  maxRetries: 0,
  supportsGoalTokenBudget: true,
  supportsGoalCostBudget: false,
  supportsSteering: true,
  supportsCompaction: true,
  supportsOutputSchema: true,
  supportsReasoningEffort: true,
  supportsDelegation: false,
  executionPolicy: { mode: "execute", osSandbox: false, toolPolicy: {} },
  protectedPaths: [],
};

const { server, close } = await createNativeServer(config as never);
server.listen(Number(process.env.E2E_PORT || 4175), "127.0.0.1");
await once(server, "listening");
const address = server.address() as { port: number };
console.log(`fixture server: http://127.0.0.1:${address.port}/`);
console.log(`fixture project: ${root}`);

const shutdown = async () => {
  await close();
  provider.close();
  provider.closeAllConnections();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
if (process.env.E2E_ONCE === "1") setTimeout(() => void shutdown(), 1000);

