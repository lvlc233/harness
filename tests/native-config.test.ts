import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeConfig } from "../scripts/serve-native";

test("standalone defaults belong to the Harness repository", async () => {
  const config = await nativeConfig();
  const root = fileURLToPath(new URL("../", import.meta.url));
  if (!process.env.NONLINEAR_WORKSPACE) assert.equal(config.cwd, resolve(root));
  if (!process.env.HARNESS_STORAGE) assert.equal(config.storage, resolve(root, ".local/native-harness"));
});
