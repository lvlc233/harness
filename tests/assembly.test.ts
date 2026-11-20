import assert from "node:assert/strict";
import test from "node:test";
import { createAssembly, type Plugin } from "../src/harness/assembly.ts";

test("挂上时安装，卸下时撤销", async () => {
  const log: string[] = [];
  const plugin: Plugin = {
    install(host) {
      log.push(`install:${String(host.config)}`);
      host.effect(() => log.push("cleanup"));
    },
  };

  const assembly = createAssembly();
  await assembly.load([{ id: "a", plugin, config: "x" }]);
  assert.deepEqual(log, ["install:x"]);

  await assembly.dispose();
  assert.deepEqual(log, ["install:x", "cleanup"]);
});

test("关掉的行不安装", async () => {
  const installed: string[] = [];
  const plugin = (id: string): Plugin => ({ install: () => void installed.push(id) });

  const assembly = createAssembly();
  await assembly.load([
    { id: "on", plugin: plugin("on") },
    { id: "off", plugin: plugin("off"), disabled: true },
  ]);

  assert.deepEqual(installed, ["on"]);
  await assembly.dispose();
});

test("同一个 id 出现两次时后面的生效", async () => {
  const seen: unknown[] = [];
  const plugin: Plugin = { install: host => void seen.push(host.config) };

  const assembly = createAssembly();
  await assembly.load([
    { id: "same", plugin, config: "first" },
    { id: "same", plugin, config: "second" },
  ]);

  assert.deepEqual(seen, ["second"]);
  await assembly.dispose();
});

test("缺能力时拒绝安装，并说清缺哪个", async () => {
  const plugin: Plugin = { needs: ["tools"], install: () => {} };
  const assembly = createAssembly();

  await assert.rejects(assembly.load([{ id: "needs-tools", plugin }]), /需要能力 "tools"/);
  await assembly.dispose();
});

test("有人交出的能力可以按名字取到", async () => {
  const provider: Plugin = {
    install(host) {
      host.provide("fruit", { kind: "apple" });
    },
  };
  const consumer: Plugin = {
    needs: ["fruit"],
    install(host) {
      assert.deepEqual(host.get("fruit"), { kind: "apple" });
    },
  };

  const assembly = createAssembly();
  await assembly.load([
    { id: "provider", plugin: provider },
    { id: "consumer", plugin: consumer },
  ]);

  assert.deepEqual(assembly.get("fruit"), { kind: "apple" });
  await assembly.dispose();
});

test("卸载之后，交出的东西跟着消失", async () => {
  const provider: Plugin = { install: host => void host.provide("fruit", 1) };
  const assembly = createAssembly();
  await assembly.load([{ id: "provider", plugin: provider }]);
  assert.equal(assembly.get("fruit"), 1);

  await assembly.dispose();
  assert.equal(assembly.get("fruit"), undefined);
});

test("换一串：旧的整串卸干净", async () => {
  const log: string[] = [];
  const first = {
    id: "a",
    plugin: {
      install: (host: { provide<T>(name: string, value: T): void; effect(cleanup: () => unknown): void }) => {
        host.provide("who", "first");
        host.effect(() => log.push("first off"));
      },
    },
  };
  const second = {
    id: "b",
    plugin: {
      install: (host: { provide<T>(name: string, value: T): void; effect(cleanup: () => unknown): void }) => {
        host.provide("who", "second");
        host.effect(() => log.push("second off"));
      },
    },
  };

  const assembly = createAssembly();
  await assembly.load([first]);
  assert.equal(assembly.get("who"), "first");

  await assembly.replace([second]);
  assert.equal(assembly.get("who"), "second");
  assert.deepEqual(log, ["first off"]);

  await assembly.dispose();
  assert.deepEqual(log, ["first off", "second off"]);
  assert.equal(assembly.get("who"), undefined);
});

test("换一串挂不起来时，旧的那串原样还在", async () => {
  const log: string[] = [];
  const good = {
    id: "a",
    plugin: {
      install: (host: { provide<T>(name: string, value: T): void; effect(cleanup: () => unknown): void }) => {
        host.provide("who", "old");
        host.effect(() => log.push("old off"));
      },
    },
  };
  const bad = {
    id: "b",
    plugin: {
      install: () => {
        throw new Error("坏插件");
      },
    },
  };

  const assembly = createAssembly();
  await assembly.load([good]);
  await assert.rejects(assembly.replace([bad]), /坏插件/);

  assert.equal(assembly.get("who"), "old");
  assert.deepEqual(log, []);
  await assembly.dispose();
});

test("再挂一层：同 id 覆盖，旧的先卸下", async () => {
  const log: string[] = [];
  const plugin = (value: string) => ({
    install: (host: { provide<T>(name: string, value: T): void; effect(cleanup: () => unknown): void }) => {
      host.provide("who", value);
      host.effect(() => log.push(`off:${value}`));
    },
  });

  const assembly = createAssembly();
  await assembly.load([{ id: "x", plugin: plugin("one") }]);
  await assembly.load([{ id: "x", plugin: plugin("two") }]);

  assert.equal(assembly.get("who"), "two");
  assert.deepEqual(log, ["off:one"]);
  await assembly.dispose();
});

test("再挂一层：disabled 把已有的行关掉", async () => {
  const plugin = {
    install: (host: { provide<T>(name: string, value: T): void }) => {
      host.provide("who", "on");
    },
  };

  const assembly = createAssembly();
  await assembly.load([{ id: "x", plugin }]);
  assert.equal(assembly.get("who"), "on");

  await assembly.load([{ id: "x", plugin, disabled: true }]);
  assert.equal(assembly.get("who"), undefined);
  await assembly.dispose();
});
