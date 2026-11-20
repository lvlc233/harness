/**
 * Docker 实现：每条命令起一个只读、断网、限资源的容器。
 *
 * 实现层，允许直接使用 node 模块。
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import type { Sandbox, SandboxResult } from "../constitution/sandbox/sandbox";

const exec = promisify(execFile);

async function docker(args: string[], signal?: AbortSignal) {
  return exec("docker", args, {
    signal,
    timeout: 15_000,
    windowsHide: true,
    encoding: "utf8",
  });
}

/** 在本机 Linux 容器中执行命令。工作区由宿主配置，容器内只读。 */
export function createDockerSandbox({
  image,
  timeoutMs = 15_000,
  workspace,
}: { image: string; timeoutMs?: number; workspace?: string }): Sandbox {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/@:-]*$/.test(image)) throw new Error("Invalid Docker image");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError("Invalid sandbox timeout");
  }

  return {
    async run(args: readonly string[], signal?: AbortSignal): Promise<SandboxResult> {
      const [command, ...commandArgs] = args;
      if (!command) throw new Error("Sandbox command is required");
      signal?.throwIfAborted();
      const mounts: string[] = [];
      if (workspace !== undefined) {
        if (!isAbsolute(workspace)) throw new Error("Sandbox workspace must be an absolute directory");
        const source = await realpath(workspace);
        if (/[,"\r\n]/.test(source) || !(await stat(source)).isDirectory()) {
          throw new Error("Invalid sandbox workspace directory");
        }
        mounts.push("--mount", `type=bind,source=${source},target=/workspace,readonly`, "--workdir", "/workspace");
      }
      signal?.throwIfAborted();

      const name = "harness-sandbox-" + randomUUID();
      const deadline = AbortSignal.timeout(timeoutMs);
      const execution = signal ? AbortSignal.any([signal, deadline]) : deadline;
      let created = false;
      try {
        // Finish creation before attaching cancellation to execution, so cleanup can target a known container.
        await docker([
          "create", "--name", name, "--pull", "never", "--platform", "linux",
          "--network", "none", "--read-only", "--cap-drop", "ALL",
          "--security-opt", "no-new-privileges", "--user", "65534:65534",
          "--memory", "128m", "--cpus", "1", "--pids-limit", "64",
          ...mounts,
          "--entrypoint", command, image, ...commandArgs,
        ]);
        created = true;
        execution.throwIfAborted();
        try {
          const { stdout, stderr } = await exec("docker", ["start", "--attach", name], {
            signal: execution, windowsHide: true, encoding: "utf8",
          });
          execution.throwIfAborted();
          return { stdout, stderr, exitCode: 0 };
        } catch (error) {
          execution.throwIfAborted();
          if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "number" ||
              !("stdout" in error) || typeof error.stdout !== "string" ||
              !("stderr" in error) || typeof error.stderr !== "string") throw error;

          const { stdout } = await docker(["inspect", "--format", "{{.State.Status}} {{.State.ExitCode}}", name], execution);
          if (stdout.trim() !== "exited " + error.code) throw error;
          return { stdout: error.stdout, stderr: error.stderr, exitCode: error.code };
        }
      } finally {
        if (created) await docker(["rm", "--force", "--volumes", name]);
      }
    },
  };
}
