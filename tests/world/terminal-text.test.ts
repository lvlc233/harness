import { test } from "node:test";
import assert from "node:assert/strict";
import { terminalText } from "../../clients/terminal/text";

test("terminal rendering removes control sequences while preserving readable content", () => {
  assert.equal(terminalText("plain\n中文\ttext"), "plain\n中文\ttext");
  assert.equal(terminalText("before\x1b[2Jafter"), "beforeafter");
  assert(!terminalText("\x1b]52;c;clipboard\x07safe").includes("\x1b"));
  assert.equal(terminalText("a\rb\x00\x9b"), "ab");
});
