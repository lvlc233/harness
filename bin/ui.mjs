#!/usr/bin/env node
import { tsImport } from "tsx/esm/api";

const { start } = await tsImport("../src/ui/main.ts", import.meta.url);
try {
  const started = await start();
  console.log(`界面在 ${started.url}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
