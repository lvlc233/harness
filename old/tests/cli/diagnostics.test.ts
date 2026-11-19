import { test } from "node:test";
import assert from "node:assert/strict";
import { configDiagnostics } from "../../src/cli/diagnostics";

test("configuration diagnostics use an allowlist and never expose credentials", () => {
  const result = configDiagnostics({ cwd: process.cwd(), storage: "private-store", port: 0,
    baseUrl: "https://example.com/v1", model: "test", apiKey: "SECRET_KEY_SENTINEL", maxTokens: 100,
    timeoutMs: 1000, maxSteps: 3, mcpServers: [{ name: "external", command: "node", args: ["SECRET_ARG_SENTINEL"], envVars: ["SECRET_ENV_NAME"] }],
  });
  assert.equal(result.credentialsConfigured, true);
  assert.equal(result.capabilities.osSandbox, false);
  const text = JSON.stringify(result);
  assert(!text.includes("SECRET"));
  assert(!text.includes("envVars"));
});
