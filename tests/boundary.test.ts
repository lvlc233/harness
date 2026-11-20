import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "src");

/**
 * 每层允许引用的层（含自己），依赖只能向下。
 *
 * 加层、改依赖方向必须同时改这张表和 AGENTS.md，否则"未登记目录"那条测试会失败。
 */
const layers: Record<string, string[]> = {
  contract: ["contract"],
  kernel: ["contract", "kernel"],
  organizations: ["contract", "constitution", "organizations", "providers", "tools"],
  constitution: ["contract", "constitution"],
  tools: ["contract", "constitution", "tools"],
  providers: ["contract", "providers"],
  adapters: ["contract", "constitution", "kernel", "providers", "adapters"],
  service: ["contract", "kernel", "organizations", "constitution", "tools", "providers", "adapters", "service"],
  cli: ["contract", "kernel", "organizations", "constitution", "tools", "providers", "adapters", "service", "cli"],
};

/** 迁移前的旧层名，不允许重新长出来；要加层请改上面的表并说明职责。 */
const retired = ["shared", "world", "run", "domain", "runtime", "loops"];

const sourceFiles = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|mts|mjs)$/.test(entry.name) ? [full] : [];
  });

const importPattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(\.[^"']+)\1/g;

function resolveTarget(fromFile: string, specifier: string): string | undefined {
  const base = resolve(dirname(fromFile), specifier.split("?")[0]!);
  const candidates = [base, `${base}.ts`, `${base}.mts`, `${base}.mjs`, join(base, "index.ts")];
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
}

const layerOf = (file: string): string | undefined => {
  const parts = relative(src, file).split(sep);
  return parts.length > 1 ? parts[0] : undefined;
};

test("source layers only import downward", () => {
  const violations: string[] = [];
  for (const file of sourceFiles(src)) {
    const from = layerOf(file);
    if (!from || !layers[from]) continue;
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(importPattern)) {
      const target = resolveTarget(file, match[2]!);
      if (!target || !target.startsWith(src)) continue;
      const to = layerOf(target);
      if (!to || !layers[to] || to === from) continue;
      if (!layers[from]!.includes(to))
        violations.push(`${relative(root, file)} imports ${relative(root, target)} (${from} -> ${to})`);
    }
  }
  assert.deepEqual(violations, [], `层间依赖方向错误:\n${violations.join("\n")}`);
});

test("every src directory is a registered layer", () => {
  const unregistered = readdirSync(src, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith(".") && entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => !layers[name]);
  assert.deepEqual(unregistered, [], `未登记的分层目录，请同时改 layers 表与 AGENTS.md: ${unregistered.join(", ")}`);
});

test("src root only holds layer directories", () => {
  const loose = readdirSync(src, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith("."))
    .filter((entry) => entry.isFile() || entry.isSymbolicLink())
    .map((entry) => entry.name);
  assert.deepEqual(loose, [], `src 根目录不允许散放文件，请放进某一层: ${loose.join(", ")}`);
});

test("retired layers stay gone", () => {
  for (const name of retired)
    assert.equal(existsSync(join(src, name)), false, `${name} 已并入其他层，不要重新创建`);
});

test("constitution stays pure", () => {
  const constitution = join(src, "constitution");
  if (!existsSync(constitution)) return;
  const violations: string[] = [];
  for (const file of sourceFiles(constitution)) {
    if (/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])node:/.test(readFileSync(file, "utf8")))
      violations.push(relative(root, file));
  }
  assert.deepEqual(violations, [], `构成层只描述、不做：不允许直接使用 node 模块\n${violations.join("\n")}`);
});
