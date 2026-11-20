import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Model, ModelRequest } from "../src/providers/contract.ts";
import { start, type Started } from "../src/ui/main.ts";

const env = (values: Record<string, string>): NodeJS.ProcessEnv => values as NodeJS.ProcessEnv;

function scripted(): { model: Model; requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    requests,
    model: {
      id: "fake",
      async ask(request, _signal, observer) {
        requests.push(request);
        observer?.onText?.("好");
        return { kind: "final", text: "好" };
      },
    },
  };
}

async function startWith(dir: string, providers: { requests: ModelRequest[] } & { model: Model }): Promise<Started> {
  return start({
    port: 0,
    env: env({
      HARNESS_PROVIDER: "openai-chat",
      HARNESS_MODEL: "m",
      HARNESS_API_KEY: "k",
      HARNESS_DIR: dir,
    }),
    providers: [{ id: "fake", open: () => providers.model }],
  });
}

test("没配模型：页面能开，状态说清，发不出去", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-ui-"));
  const started = await start({ port: 0, env: env({ HARNESS_DIR: dir, HARNESS_WORKSPACE: dir }) });
  try {
    const page = await fetch(`${started.url}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /New Harness/);

    const state = await (await fetch(`${started.url}/api/state`)).json();
    assert.equal(state.configured, false);
    assert.deepEqual(state.sessions, []);

    const turn = await fetch(`${started.url}/api/turn`, {
      method: "POST",
      body: JSON.stringify({ session: "x", input: "你好" }),
    });
    assert.equal(turn.status, 503);
    assert.match((await turn.json()).error, /没配模型/);
  } finally {
    await started.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("配了模型：开会话、走一轮、边跑边报，日志里能看到", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-ui-"));
  const scriptedModel = scripted();
  const started = await startWith(dir, scriptedModel);
  try {
    const created = await (await fetch(`${started.url}/api/sessions`, {
      method: "POST",
      body: JSON.stringify({}),
    })).json();
    assert.ok(created.id);

    const response = await fetch(`${started.url}/api/turn`, {
      method: "POST",
      body: JSON.stringify({ session: created.id, input: "你好" }),
    });
    assert.equal(response.status, 200);
    const frames = (await response.text()).split("\n\n").filter(Boolean);
    assert.ok(frames.some(frame => frame.includes('"type":"delta"')));
    assert.ok(frames.some(frame => frame.includes('"type":"done"')));

    const session = await (await fetch(`${started.url}/api/sessions/${created.id}`)).json();
    const items = session.events.filter((event: { kind: string }) => event.kind === "item");
    assert.deepEqual(items.map((event: { item: { kind: string; text?: string } }) => event.item.text), ["你好", "好"]);
  } finally {
    await started.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("换模式：下一次请求就不带工具了", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-ui-"));
  const scriptedModel = scripted();
  const started = await startWith(dir, scriptedModel);
  try {
    const created = await (await fetch(`${started.url}/api/sessions`, {
      method: "POST",
      body: JSON.stringify({}),
    })).json();

    const switched = await (await fetch(`${started.url}/api/mode`, {
      method: "POST",
      body: JSON.stringify({ mode: "answer" }),
    })).json();
    assert.equal(switched.mode, "answer");

    await (await fetch(`${started.url}/api/turn`, {
      method: "POST",
      body: JSON.stringify({ session: created.id, input: "你好" }),
    })).text();

    assert.equal(scriptedModel.requests.at(-1)?.tools, undefined);
  } finally {
    await started.close();
    await rm(dir, { recursive: true, force: true });
  }
});
