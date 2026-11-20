import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { test } from "node:test";
import { connectConversation } from "../src/organizations/conversation/protocols/connect";
import { chatCompletionsProtocol } from "../src/organizations/conversation/protocols/protocols";
import { createConversationOrganization } from "../src/organizations/conversation/loop";
import { createModelProviders } from "../src/service/model-providers";
import { tool } from "../src/tools/tool";

const signal = new AbortController().signal;
const control = { signal, wait: () => { throw new Error("unexpected wait"); } };
const append = async () => {};
const ports = { append, runId: "test" };

test("an application can register a gateway with its own authentication and reuse a built-in protocol", async t => {
  const seen: { url: string | undefined; headers: IncomingHttpHeaders; body: string }[] = [];
  const call = { id: "call_add", type: "function", function: { name: "add", arguments: '{"a":2,"b":3}' } };
  const server = createServer(async (request, response) => {
    let body = "";
    request.setEncoding("utf8");
    for await (const chunk of request) body += chunk;
    seen.push({ url: request.url, headers: request.headers, body });
    const choice = seen.length === 1
      ? { finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [call] } }
      : { finish_reason: "stop", message: { role: "assistant", content: "5" } };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [choice] }));
  });
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const gateway = {
    id: "gateway",
    open: (model: string) => connectConversation(chatCompletionsProtocol, {
      endpoint: `http://127.0.0.1:${address.port}/gateway/chat`,
      model,
      headers: { "x-gateway-key": "gateway-test-key" },
    }),
  };
  const providers = createModelProviders([gateway]);
  assert.throws(() => createModelProviders([gateway, gateway]), /duplicate/i);
  assert.throws(() => providers.open("missing", "test-model"), /unknown/i);
  const add = tool("add", {
    description: "Add two numbers.",
    input: { a: "number", b: "number" },
    execute: ({ a, b }) => a + b,
  });
  const run = createConversationOrganization<string>({
    model: providers.open("gateway", "test-model"),
    tools: [add],
    maxSteps: 2,
  });
  assert.equal(await run([], ports)("Add 2 and 3.", control), "5");
  assert.equal(seen.length, 2);
  for (const request of seen) {
    assert.equal(request.url, "/gateway/chat");
    assert.equal(request.headers["x-gateway-key"], "gateway-test-key");
    assert.equal(request.headers.authorization, undefined);
    assert.equal(JSON.parse(request.body).model, "test-model");
  }
  const sent = JSON.parse(seen[0].body);
  assert.equal(sent.tools[0].function.name, "add");
  const continuation = JSON.parse(seen[1].body).messages;
  assert.deepEqual(continuation[1], { role: "assistant", content: null, tool_calls: [call] });
  assert.deepEqual(continuation[2], { role: "tool", tool_call_id: "call_add", content: "5" });
});
