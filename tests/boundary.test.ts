import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "src");

/** Each layer may only import from the layers listed here (itself included). */
const layers: Record<string, string[]> = {
  contract: ["contract"],
  shared: ["contract", "shared"],
  world: ["contract", "shared", "world"],
  kernel: ["contract", "shared", "world", "kernel"],
  run: ["contract", "shared", "world", "kernel", "run"],
  service: ["contract", "shared", "world", "kernel", "run", "service"],
  cli: ["contract", "shared", "world", "kernel", "run", "service", "cli"],
};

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

test("migrated legacy directories stay gone", () => {
  for (const legacy of ["scripts", "runtime", "src/domain"]) 
    assert.equal(existsSync(join(root, legacy)), false, `${legacy} 已迁入 src/，不要重新创建`);
});
