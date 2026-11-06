#!/usr/bin/env node
import { tsImport } from "tsx/esm/api";

const { harnessCli } = await tsImport("../scripts/harness-cli.ts", import.meta.url);
process.exitCode = await harnessCli(process.argv.slice(2));
