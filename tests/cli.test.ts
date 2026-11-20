import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs, readConfig } from "../src/cli/config.ts";

const env = (values: Record<string, string>): NodeJS.ProcessEnv => values as NodeJS.ProcessEnv;

test("读配置：默认走 chat，工作区是当前目录，日志在 .local/harness", () => {
  const config = readConfig(env({ HARNESS_MODEL: "m", HARNESS_API_KEY: "k" }), ["run", "你好"]);
  assert.equal(config.provider, "openai-chat");
  assert.equal(config.model, "m");
  assert.equal(config.apiKey, "k");
  assert.equal(config.input, "你好");
  assert.equal(config.mode, "agent");
  assert.ok(config.dataDir.includes(".local"));
  assert.ok(config.dataDir.includes("harness"));
});

test("读配置：缺什么就说什么", () => {
  assert.throws(() => readConfig(env({ HARNESS_API_KEY: "k" }), ["run", "你好"]), /HARNESS_MODEL/);
  assert.throws(() => readConfig(env({ HARNESS_MODEL: "m" }), ["run", "你好"]), /API_KEY/);
  assert.throws(() => readConfig(env({ HARNESS_MODEL: "m", HARNESS_API_KEY: "k" }), ["run"]), /一句话/);
  assert.throws(
    () => readConfig(env({ HARNESS_MODEL: "m", HARNESS_API_KEY: "k", HARNESS_PROVIDER: "自作主张" }), ["run", "你好"]),
    /不认识的供应商/,
  );
  assert.throws(
    () => readConfig(env({ HARNESS_MODEL: "m", HARNESS_API_KEY: "k" }), ["run", "你好", "--啥"]),
    /不认识的参数/,
  );
});

test("命令行参数盖过环境变量", () => {
  const config = readConfig(
    env({ HARNESS_MODEL: "m", HARNESS_API_KEY: "k", HARNESS_MODE: "answer", HARNESS_SESSION: "s1" }),
    ["run", "看一下", "--mode", "agent", "--session", "s2", "--verbose"],
  );
  assert.equal(config.mode, "agent");
  assert.equal(config.session, "s2");
  assert.equal(config.verbose, true);
  assert.equal(config.input, "看一下");
});

test("参数解析：run 可以省掉，值不能缺", () => {
  assert.equal(parseArgs(["你好"]).input, "你好");
  assert.throws(() => parseArgs(["run", "你好", "--dir"]), /要跟一个值/);
});
