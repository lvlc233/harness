/**
 * sandbox 这项能力本身：把一个位置交给别人用。
 */
import type { Plugin } from "../harness/assembly";
import { createLocalSandbox, type Sandbox } from "./sandbox";

export type { RunOptions, RunResult, Sandbox, SandboxEntry } from "./sandbox";

/** 本机的一个目录。 */
export function localSandbox(root: string, name = "local"): Plugin {
  return {
    install(host) {
      const sandbox: Sandbox = createLocalSandbox(root, name);
      host.provide("sandbox", sandbox);
    },
  };
}
