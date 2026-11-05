import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { DshRuntime } from "../scripts/dsh-runtime";
import { createDshServer } from "../scripts/serve-dsh";
import { createDshHost, dshPrompt } from "../src/adapters/local-dsh";
import { makeBox } from "../src/domain/seed";
import type { HostEvent, Message } from "../src/domain/types";

const message: Message = {
  id: "now",
  role: "user",
  content: "读取测试文件",
  createdAt: 1,
};

test("DSH context uses explicit UI projection once; text attachments preflight rejects unsupported files", () => {
  const box = makeBox({
    id: "dsh-context",
    title: "test",
    messages: [
      { ...message, id: "excluded", content: "must not send" },
      message,
    ],
    context: {
      instructions: "引用证据",
      includeSource: true,
      excludedMessageIds: ["excluded"],
    },
  });
  const prompt = dshPrompt(box, message);
  assert(!prompt.includes("must not send"));
  assert.equal(prompt.split(message.content).length - 1, 1);
  assert(prompt.includes("引用证据"));
  assert.throws(() =>
    dshPrompt(box, {
      ...message,
      attachments: [
        {
          id: "binary",
          name: "data.bin",
          type: "application/octet-stream",
          size: 1,
        },
      ],
    }),
  );
});

test("DSH adapter handles split UTF8, actual activities, incomplete and failed endings; stop signal reaches fetch", async () => {
  const box = makeBox({ id: "b", title: "b" });
  const signal = new AbortController().signal;
  let captured: RequestInit | undefined;
  const events: HostEvent[] = [];
  const bytes = new TextEncoder().encode(
    JSON.stringify({ type: "text", text: "真实结果" }) +
      "\n" +
      JSON.stringify({
        type: "activity",
        label: "read",
        detail: "fixture",
        status: "done",
      }) +
      "\n" +
      JSON.stringify({ type: "done" }) +
      "\n",
  );
  const host = createDshHost(
    { models: ["deepseek-v4.1-flash"], cwd: "fixture" },
    async (_url, init) => {
      captured = init;
      return new Response(
        new ReadableStream({
          start(controller) {
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
            controller.close();
          },
        }),
      );
    },
  );
  await host.send({ workspaceId: "w", box, message, signal }, (e) =>
    events.push(e),
  );
  assert.equal(captured?.signal, signal);
  assert.equal(events[0].type, "text");
  assert.equal(events[0].type === "text" && events[0].text, "真实结果");
  assert.equal(host.capabilities.permissionControl, false);
  assert.equal(host.capabilities.permissionLabel, "读取与搜索");
  assert.equal(host.capabilities.isolatedTasks, undefined);
  for (const data of [
    '{"type":"text","text":"partial"}\n',
    '{"type":"error","message":"failed"}\n{"type":"done"}\n',
  ]) {
    const broken = createDshHost(
      { models: ["m"], cwd: "fixture" },
      async () => new Response(data),
    );
    await assert.rejects(
      broken.send({ workspaceId: "w", box, message, signal }, () => {}),
    );
  }
});

test("DSH HTTP bridge rejects foreign origins, model changes and execution inputs; credentials never enter discovery", async () => {
  let calls = 0;
  const server = createDshServer({
    executable: "unused",
    args: [],
    cwd: "fixture-workspace",
    env: { OPENCODE_API_KEY: "private-fixture-key" },
    provider: "opencode-go",
    model: "deepseek-v4.1-flash",
    runtime: () => ({
      async run(_prompt, emit) {
        calls++;
        emit({ type: "done" });
      },
      async stop() {},
    }),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const body = {
    workspaceId: "w",
    boxId: "b",
    model: "deepseek-v4.1-flash",
    prompt: "test",
  };
  try {
    const discovery = await (await fetch(origin + "/api/local-runtime")).text();
    assert(!discovery.includes("private-fixture-key"));
    assert(discovery.includes('"provider":"dsh"'));
    for (const [headers, input, status] of [
      [
        { origin: "https://foreign.test", "content-type": "application/json" },
        body,
        403,
      ],
      [
        { "content-type": "application/json" },
        { ...body, model: "other" },
        400,
      ],
      [{ "content-type": "application/json" }, { ...body, prompt: "" }, 400],
      [
        { "content-type": "application/json" },
        { ...body, executable: "untrusted" },
        400,
      ],
    ] as const) {
      const response = await fetch(origin + "/api/dsh/turn", {
        method: "POST",
        headers,
        body: JSON.stringify(input),
      });
      assert.equal(response.status, status);
    }
    assert.equal(calls, 0);
    const response = await fetch(origin + "/api/dsh/turn", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert((await response.text()).includes('"done"'));
    assert.equal(calls, 1);
    assert.equal(
      (await fetch(origin + "/api/go/v1/chat/completions", { method: "POST" }))
        .status,
      404,
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("server deadline reaches the browser as a timeout rather than an unexplained truncated stream", async () => {
  const server = createDshServer({
    executable: "unused",
    args: [],
    cwd: "fixture",
    env: {},
    provider: "fixture",
    model: "m",
    turnTimeoutMs: 20,
    runtime: () => ({
      async run(_prompt, _emit, signal) {
        await new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      },
      async stop() {},
    }),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/dsh/turn`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspaceId: "w",
          boxId: "b",
          model: "m",
          prompt: "fixture",
        }),
      },
    );
    const data = await response.text();
    assert(data.includes("超时"));
    assert(!data.includes('"type":"done"'));
    const host = createDshHost(
      { models: ["m"], cwd: "fixture" },
      async () => new Response(data),
    );
    await assert.rejects(
      host.send(
        {
          workspaceId: "w",
          box: makeBox({ id: "b", title: "b" }),
          message,
          signal: new AbortController().signal,
        },
        () => {},
      ),
      /超时/,
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("SDK process maps actual messages/tools and stops only its owned turn; replayed events are deduplicated", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".local/tmp/dsh-test-"));
  const script = resolve(directory, "peer.mjs");
  await writeFile(
    script,
    `import {createInterface} from 'node:readline';
const send=x=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...x})+'\\n');
let session;createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);
if(r.method==='initialize')send({id:r.id,result:{serverInfo:{name:'deepseek-harness-sdk-runtime'}}});
if(r.method==='session/prompt'){session=r.params.sessionId;send({id:r.id,result:{messageId:'user'}});
const notify=event=>send({method:'session.event',params:{sessionId:session,event}});
const e={seq:1,type:'assistant/message',data:{message:{content:[{type:'tool-call',id:'read-1',name:'read',input:'{"file_path":"fixture.txt"}'}]}}};notify(e);notify(e);
notify({seq:2,type:'tool/result',data:{message:{source:{callId:'read-1'},content:[{type:'text',text:'fixture contents'}]}}});
notify({seq:3,type:'assistant/message',data:{message:{content:[{type:'text',text:'completed'}]}}});}
if(r.method==='session/wait')send({id:r.id,result:{}});});`,
  );
  const options = {
    executable: process.execPath,
    args: [script],
    cwd: directory,
    env: process.env,
    provider: "fixture",
    model: "fixture",
  };
  const runtime = new DshRuntime(options);
  const events: HostEvent[] = [];
  try {
    await runtime.run(
      "fixture",
      (event) => events.push(event),
      new AbortController().signal,
    );
    assert.equal(events.filter((e) => e.type === "text").length, 1);
    assert.equal(
      events.filter(
        (e) =>
          e.type === "activity" &&
          e.status === "running" &&
          e.label.startsWith("read"),
      ).length,
      1,
    );
    assert(
      events.some(
        (e) =>
          e.type === "activity" &&
          e.detail === "fixture contents" &&
          e.status === "done",
      ),
    );
    assert.equal(events.at(-1)?.type, "done");
    const stopped = new DshRuntime(options);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(stopped.run("fixture", () => {}, controller.signal));
  } finally {
    await runtime.stop();
    assert(directory.startsWith(resolve(".local/tmp") + sep));
    await rm(directory, { recursive: true, force: true });
  }
});
