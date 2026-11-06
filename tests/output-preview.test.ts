import { test } from "node:test";
import assert from "node:assert/strict";
import { outputPreview } from "../scripts/kernel/output-preview";

test("tool preview bounds line count and retains the final diagnostic", () => {
  const text = "header\n" + "row\n".repeat(1000) + "FINAL_DIAGNOSTIC";
  const preview = outputPreview(text)!;
  assert(preview.head.startsWith("header")); assert(preview.tail.endsWith("FINAL_DIAGNOSTIC"));
  assert(preview.head.split("\n").length <= 150); assert(preview.tail.split("\n").length <= 50);
  assert.equal(outputPreview("short"), undefined);
});
