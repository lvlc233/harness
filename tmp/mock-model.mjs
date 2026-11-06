import { createServer } from "node:http";

/**
 * 最小 OpenAI chat-completions 兼容 mock（SSE）。
 * 第一条请求要求调用 terminal；看到工具结果后给一段文字收尾。
 * 只用于本地验收路径，不连外网。
 */
const planCall = {
  id: "call_mock_plan_1",
  type: "function",
  function: {
    name: "update_plan",
    arguments: JSON.stringify({
      expectedVersion: 0,
      explanation: "两步：先确认环境，再执行命令",
      steps: [{ step: "核对工作目录", status: "completed" }, { step: "执行 echo 并汇报", status: "in_progress" }],
    }),
  },
};

const writeCall = {
  id: "call_mock_write_1",
  type: "function",
  function: {
    name: "write",
    arguments: JSON.stringify({ path: "tmp/mock-checkpoint.txt", text: "harness mock checkpoint\n" }),
  },
};

const toolCall = {
  id: "call_mock_terminal_1",
  type: "function",
  function: {
    name: "terminal",
    arguments: JSON.stringify({ command: "echo HARNESS_MOCK_OK", timeout_ms: 5000 }),
  },
};

function sendChunk(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function chunk(delta, finish = null) {
  return {
    id: "chatcmpl-mock",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: "mock-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

const server = createServer((req, res) => {
  if (req.method !== "POST") {
    res.writeHead(404).end();
    return;
  }
  let body = "";
  req.on("data", (part) => { body += part; });
  req.on("end", () => {
    let parsed = {};
    try { parsed = JSON.parse(body); } catch { /* keep empty */ }
    const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
    const toolResults = messages.filter((message) => message.role === "tool").length;

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
    });

    sendChunk(res, chunk({ role: "assistant", content: "" }));

    if (toolResults === 0) {
      sendChunk(res, chunk({ tool_calls: [{ index: 0, ...planCall }] }));
      sendChunk(res, chunk({}, "tool_calls"));
    } else if (toolResults === 1) {
      sendChunk(res, chunk({ tool_calls: [{ index: 0, ...toolCall }] }));
      sendChunk(res, chunk({}, "tool_calls"));
    } else if (toolResults === 2) {
      sendChunk(res, chunk({ tool_calls: [{ index: 0, ...writeCall }] }));
      sendChunk(res, chunk({}, "tool_calls"));
    } else {
      const text = "命令执行完了，输出是 HARNESS_MOCK_OK。";
      for (const piece of [text.slice(0, 8), text.slice(8)]) {
        sendChunk(res, chunk({ content: piece }));
      }
      sendChunk(res, chunk({}, "stop"));
    }

    sendChunk(res, {
      id: "chatcmpl-mock",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "mock-model",
      choices: [],
      usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
    });
    res.write("data: [DONE]\n\n");
    res.end();
  });
});

server.listen(57490, "127.0.0.1", () => {
  console.log("mock model on http://127.0.0.1:57490");
});
