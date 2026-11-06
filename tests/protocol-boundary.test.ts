import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

test("core runtime imports the standalone protocol rather than legacy canvas types", async () => {
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (/\.(ts|mjs|mts)$/.test(entry.name)) {
        const text = await readFile(path, "utf8");
        assert(!/from\s+["'][^"']*domain\/(types|validation)["']/.test(text), path);
      }
    }
  };
  for (const directory of ["scripts", "runtime", "clients/terminal"]) await visit(directory);
});
