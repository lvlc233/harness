import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeConfig } from "../../src/service/config";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("standalone defaults belong to the Harness repository", async () => {
  const config = await nativeConfig();
  const root = fileURLToPath(new URL("../../", import.meta.url));
  if (!process.env.HARNESS_WORKSPACE && !process.env.NONLINEAR_WORKSPACE) assert.equal(config.cwd, resolve(root));
  if (!process.env.HARNESS_STORAGE) assert.equal(config.storage, resolve(root, ".local/native-harness"));
});

test("whole-run deadlines are opt-in through YAML, profiles, and the environment", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-run-timeout-"));
  const file = join(directory, "config.yml");
  const keys = ["HARNESS_CONFIG", "HARNESS_PROFILE", "HARNESS_RUN_TIMEOUT_MS"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    process.env.HARNESS_CONFIG = file;
    const load = (profile?: string) => nativeConfig({ cwd: directory, profile });
    await writeFile(file, "model: timeout-test\n");
    assert.equal((await load()).runTimeoutMs, undefined);
    await writeFile(file, "model: timeout-test\nrunTimeoutMs: 2000\nprofiles:\n  long:\n    runTimeoutMs: 3000\n");
    assert.equal((await load()).runTimeoutMs, 2000);
    assert.equal((await load("long")).runTimeoutMs, 3000);
    process.env.HARNESS_RUN_TIMEOUT_MS = "4000";
    assert.equal((await load("long")).runTimeoutMs, 4000);
    process.env.HARNESS_RUN_TIMEOUT_MS = "0";
    await assert.rejects(load(), /Invalid numeric runtime configuration/);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(file, { force: true });
    await rmdir(directory);
  }
});

test("project directory diagnostics distinguish a missing path from a file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-project-"));
  const file = join(directory, "file");
  const missing = join(directory, "missing");
  try {
    await writeFile(file, "");
    await assert.rejects(nativeConfig({ cwd: file }), { message: `Project path is not a directory: ${file}` });
    await assert.rejects(nativeConfig({ cwd: missing }), { message: `Project directory does not exist: ${missing}` });
  } finally {
    await rm(file, { force: true });
    await rmdir(directory);
  }
});

test("local model presets use loopback and allow a longer model request deadline", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-local-model-"));
  const file = join(directory, "config.yml");
  const keys = ["HARNESS_CONFIG", "HARNESS_PROFILE", "HARNESS_MODEL", "HARNESS_MODEL_PROTOCOL",
    "HARNESS_BASE_URL", "HARNESS_LOCAL_MODEL_BACKEND", "HARNESS_MODEL_TIMEOUT_MS", "HARNESS_API_KEY"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    process.env.HARNESS_CONFIG = file;
    await writeFile(file, "localModelBackend: ollama\nmodel: local-test\n");
    const load = () => nativeConfig({ cwd: directory });
    const ollama = await load();
    assert.equal(ollama.baseUrl, "http://127.0.0.1:11434/v1");
    assert.equal(ollama.timeoutMs, 600000);
    assert.equal(ollama.apiKey, undefined);
    process.env.HARNESS_LOCAL_MODEL_BACKEND = "llama.cpp";
    process.env.HARNESS_MODEL_TIMEOUT_MS = "900000";
    const llama = await load();
    assert.equal(llama.baseUrl, "http://127.0.0.1:8080/v1");
    assert.equal(llama.timeoutMs, 900000);
    await writeFile(file, "localModelBackend: ollama\n");
    await assert.rejects(load(), /Set HARNESS_MODEL or model/);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test("model aliases resolve before routing and budget validation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-model-aliases-"));
  const file = join(directory, "config.yml");
  const keys = ["HARNESS_CONFIG", "HARNESS_PROFILE", "HARNESS_MODEL", "HARNESS_DELEGATION_MODEL", "HARNESS_COMPACTION_MODEL", "HARNESS_MAX_COST_USD"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    process.env.HARNESS_CONFIG = file;
    await writeFile(file, "model: smart\ndelegationModel: fast\ncompactionModel: fast\nmodelAliases:\n  smart: primary-v1\n  fast: reader-v2\nmaxCostUsd: 1\nmodelPrices:\n  primary-v1: { input: 1, output: 2 }\n  reader-v2: { input: 0.1, output: 0.2 }\n");
    const load = () => nativeConfig({ cwd: directory });
    const config = await load();
    assert.equal(config.model, "primary-v1");
    assert.equal(config.delegationModel, "reader-v2");
    assert.equal(config.compactionModel, "reader-v2");
    process.env.HARNESS_MODEL = "fast";
    assert.equal((await load()).model, "reader-v2");
    await writeFile(file, "modelAliases: { fast: smart, smart: fast }\n");
    await assert.rejects(load(), /modelAliases must map aliases directly/);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test("reasoning effort accepts a profile setting and validates the environment override", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-reasoning-"));
  const file = join(directory, "config.yml");
  const previous = Object.fromEntries(["HARNESS_CONFIG", "HARNESS_MODEL_PROTOCOL", "HARNESS_REASONING_EFFORT"]
    .map(key => [key, process.env[key]]));
  try {
    await writeFile(file, "profiles:\n  think:\n    reasoningEffort: high\n");
    process.env.HARNESS_CONFIG = file;
    process.env.HARNESS_MODEL_PROTOCOL = "chat-completions";
    delete process.env.HARNESS_REASONING_EFFORT;
    assert.equal((await nativeConfig({ cwd: directory, profile: "think" })).reasoningEffort, "high");
    process.env.HARNESS_REASONING_EFFORT = "xhigh";
    assert.equal((await nativeConfig({ cwd: directory, profile: "think" })).reasoningEffort, "xhigh");
    process.env.HARNESS_REASONING_EFFORT = "invalid";
    await assert.rejects(nativeConfig({ cwd: directory, profile: "think" }), /Invalid reasoning effort/);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test("selected profile overlays base configuration and rejects unknown selections", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-profile-"));
  const file = join(directory, "config.yml");
  await writeFile(file, "model: base\nprofiles:\n  review:\n    model: reviewer\n    maxSteps: 2\n    maxTotalTokens: 1000\n    toolPolicy:\n      terminal: deny\n");
  const previous = { config: process.env.HARNESS_CONFIG, profile: process.env.HARNESS_PROFILE, model: process.env.HARNESS_MODEL };
  try {
    process.env.HARNESS_CONFIG = file; process.env.HARNESS_PROFILE = "review"; delete process.env.HARNESS_MODEL;
    assert.equal((await nativeConfig()).model, "reviewer");
    if (!process.env.HARNESS_MAX_STEPS) assert.equal((await nativeConfig()).maxSteps, 2);
    if (!process.env.HARNESS_MAX_TOTAL_TOKENS) assert.equal((await nativeConfig()).maxTotalTokens, 1000);
    assert.equal((await nativeConfig()).toolPolicy?.terminal, "deny");
    process.env.HARNESS_MODEL = "override";
    assert.equal((await nativeConfig()).model, "override");
    process.env.HARNESS_PROFILE = "missing";
    await assert.rejects(nativeConfig(), /profile/i);
    assert.equal((await nativeConfig({ profile: "review", cwd: directory })).cwd, directory);
    process.env.HARNESS_PROFILE = "review";
    await writeFile(file, "profiles:\n  review:\n    maxSteps: 0\n");
    await assert.rejects(nativeConfig(), /numeric configuration/);
  } finally {
    for (const [key, value] of Object.entries({ HARNESS_CONFIG: previous.config, HARNESS_PROFILE: previous.profile, HARNESS_MODEL: previous.model })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("Harness workspace variable takes precedence over the legacy name", async () => {
  const current = process.env.HARNESS_WORKSPACE;
  const legacy = process.env.NONLINEAR_WORKSPACE;
  try {
    process.env.HARNESS_WORKSPACE = process.cwd();
    process.env.NONLINEAR_WORKSPACE = resolve(process.cwd(), "missing-legacy-directory");
    assert.equal((await nativeConfig()).cwd, resolve(process.cwd()));
  } finally {
    if (current === undefined) delete process.env.HARNESS_WORKSPACE;
    else process.env.HARNESS_WORKSPACE = current;
    if (legacy === undefined) delete process.env.NONLINEAR_WORKSPACE;
    else process.env.NONLINEAR_WORKSPACE = legacy;
  }
});
