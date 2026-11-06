import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { OutputStore } from "../scripts/kernel/outputs";
import { NativeRuntime } from "../scripts/kernel/runtime";

test("truncated output survives store recreation and supports scoped readback without re-execution", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".local/tmp/outputs-"));
  try {
    const signal = new AbortController().signal;
    const store = new OutputStore(directory, resolve(directory, "project"));
    const text = '"\\\n中文'.repeat(10000);
    let calls = 0,
      round = 0;
    let outputId = "";
    const runtime = new NativeRuntime({
      maxSteps: 2,
      preserveOutput: (value, cancel) => store.preserve(value, cancel),
      tools: [
        {
          name: "large",
          description: "Large",
          parameters: { type: "object" },
          approval: false,
          async execute() {
            calls++;
            return text;
          },
        },
      ],
      async generate(messages) {
        if (++round === 1)
          return {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "large",
                type: "function",
                function: { name: "large", arguments: "{}" },
              },
            ],
          };
        const result = messages.at(-1)!.content!;
        outputId = /retained as ([a-f0-9]{64})/.exec(result)![1];
        assert(result.length < 24000);
        return { role: "assistant", content: "done" };
      },
    });
    await runtime.run("test", () => {}, signal);
    const tool = new OutputStore(
      directory,
      resolve(directory, "project"),
    ).tool();
    const page = JSON.parse(
      await tool.execute({ id: outputId, offset: 12000, limit: 3000 }, signal),
    );
    assert.equal(page.text, text.slice(12000, 15000));
    assert.equal(page.totalChars, text.length);
    assert.equal(page.nextOffset, 15000);
    assert.equal(calls, 1);
    const unicode = "a".repeat(65535) + "😀中文".repeat(20000);
    const unicodeId = await store.preserve(unicode, signal);
    const boundary = JSON.parse(await tool.execute({ id: unicodeId, offset: 65534, limit: 12 }, signal));
    assert.equal(boundary.text, unicode.slice(65534, 65546));
    assert.equal(boundary.totalChars, unicode.length);
    const cancelled = new AbortController();
    const reading = tool.execute({ id: unicodeId }, cancelled.signal);
    cancelled.abort();
    await assert.rejects(reading);
    await assert.rejects(tool.execute({ id: "../outside" }, signal));
    await assert.rejects(
      new OutputStore(directory, "other-project")
        .tool()
        .execute({ id: outputId }, signal),
    );
    await assert.rejects(tool.execute({ id: outputId }, AbortSignal.abort()));
  } finally {
    assert(directory.startsWith(resolve(".local/tmp") + sep));
    await rm(directory, { recursive: true, force: true });
  }
});
