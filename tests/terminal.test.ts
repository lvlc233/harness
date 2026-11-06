import { test } from "node:test";
import assert from "node:assert/strict";
import { runTerminal } from "../runtime/terminal.mjs";

test("terminal output limit reports the cause and retained character count", async () => {
  await assert.rejects(
    runTerminal(`node -e "process.stdout.write('x'.repeat(150000))"`, {
      cwd: process.cwd(),
      signal: new AbortController().signal,
    }),
    (error: Error) => {
      assert.match(error.message, /output limit exceeded/);
      assert.match(error.message, /128000/);
      return true;
    },
  );
});
