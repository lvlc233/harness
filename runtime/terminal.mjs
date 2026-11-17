import { spawn, execFile } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { randomUUID } from "node:crypto";
import { isAbsolute, parse, relative, resolve, sep } from "node:path";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";

export const dockerTerminalContext = "Runs in a Linux Docker container with networking disabled. Use /bin/sh syntax. The project is mounted at /workspace, which is the working directory. The container does not mount the rest of the host filesystem.";

const exec = promisify(execFile);
const ownerLabel = "io.harness.terminal-owner";
const sandboxName = "harness-terminal-";

function dockerHost() {
  const host = process.platform === "win32" ? "npipe:////./pipe/dockerDesktopLinuxEngine" :
    process.platform === "linux" ? "unix:///var/run/docker.sock" : undefined;
  if (!host) throw new Error("Terminal sandbox requires local Docker on Windows or Linux");
  return ["--host", host];
}

function dockerCommand(host, args) {
  return exec("docker", [...host, ...args], { env: terminalEnvironment(), timeout: 15000, windowsHide: true });
}

export async function checkTerminalSandbox(image) {
  if (!image) return "not-configured";
  try {
    const host = dockerHost();
    const engine = await dockerCommand(host, ["info", "--format", "{{.OSType}}"]);
    const os = engine.stdout.trim();
    if (!os) return "engine-unavailable";
    if (os !== "linux") return "non-linux-engine";
    try {
      const inspected = await dockerCommand(host, ["image", "inspect", "--format", "{{.Os}}", image]);
      return inspected.stdout.trim() === "linux" ? "ready" : "non-linux-image";
    } catch (error) {
      if (/No such image|No such object/i.test(String(error.stderr))) return "image-missing";
      return "engine-unavailable";
    }
  } catch {
    return "engine-unavailable";
  }
}

async function removeSandbox(host, container) {
  try {
    await dockerCommand(host, ["rm", "--force", "--volumes", container]);
  } catch (error) {
    if (!String(error.stderr).includes("No such container"))
      throw new Error("Could not remove the terminal sandbox container: " + container, { cause: error });
  }
}

/** Call only while holding the storage owner's exclusive lock. */
export async function recoverTerminalSandboxes(owner) {
  try {
    const host = dockerHost();
    const { stdout } = await dockerCommand(host, ["ps", "--all", "--no-trunc",
      "--filter", "label=" + ownerLabel + "=" + owner, "--format", "{{.ID}} {{.Names}}"]);
    for (const line of stdout.trim().split(/\r?\n/)) {
      const match = /^([a-f0-9]{64}) harness-terminal-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.exec(line);
      if (match) await removeSandbox(host, match[1]);
    }
  } catch (error) {
    throw new Error("Could not recover terminal sandboxes. Check the local Linux Docker engine.", { cause: error });
  }
}

export function terminalSandboxLimits(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !["cpus", "memoryMiB", "pids"].includes(key)))
    throw new Error("Invalid terminalSandboxLimits");
  const { cpus = 2, memoryMiB = 1024, pids = 128 } = value;
  if (!Number.isFinite(cpus) || cpus < 0.1 || cpus > 64 ||
      !Number.isInteger(memoryMiB) || memoryMiB < 64 || memoryMiB > 65536 ||
      !Number.isInteger(pids) || pids < 16 || pids > 4096)
    throw new Error("Invalid terminalSandboxLimits: cpus must be 0.1–64, memoryMiB 64–65536 and pids 16–4096");
  return { cpus, memoryMiB, pids };
}

/** The calling tool must obtain explicit approval regardless of backend. */
export async function runTerminal(command, { cwd, signal, timeout = 60000, onOutput, sandboxImage, sandboxOwner, sandboxLimits, protectedPaths = [] }) {
  signal?.throwIfAborted();
  if (typeof command !== "string" || !command.trim() || command.length > 12000)
    throw new Error("Invalid command");
  const options = { cwd, signal, timeout, onOutput };
  if (sandboxImage !== undefined)
    return runDocker(command, sandboxImage, options, protectedPaths, sandboxOwner, terminalSandboxLimits(sandboxLimits));
  return captureTerminal(
    process.platform === "win32" ? process.env.ComSpec || "C:/Windows/System32/cmd.exe" : "/bin/bash",
    process.platform === "win32" ? ["/d", "/s", "/c", `"${command}"`] : ["--noprofile", "--norc", "-c", command],
    options,
  );
}

async function runDocker(command, image, options, protectedPaths, owner, { cpus, memoryMiB, pids }) {
  if (typeof image !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,254}$/.test(image))
    throw new Error("Invalid terminal sandbox image");
  const workspace = await realpath(options.cwd);
  if (workspace === parse(workspace).root || /[,\r\n"]/.test(workspace) ||
      (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(workspace)))
    throw new Error("Workspace path cannot be mounted by the terminal sandbox");
  const contains = (root, target) => {
    const path = relative(root, target);
    return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
  };
  for (const path of protectedPaths) {
    const target = await realpath(path).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return resolve(path);
    });
    if (contains(workspace, target) || contains(target, workspace))
      throw new Error("Terminal sandbox requires a workspace separate from Harness storage and configuration");
  }
  options.signal?.throwIfAborted();
  const docker = dockerHost();
  const name = sandboxName + randomUUID();
  const remove = () => removeSandbox(docker, name);
  try {
    await dockerCommand(docker, ["create", "--name", name, "--pull", "never", "--platform", "linux",
        ...(owner ? ["--label", ownerLabel + "=" + owner] : []),
        "--cpus", String(cpus), "--memory", memoryMiB + "m", "--memory-swap", memoryMiB + "m",
        "--pids-limit", String(pids),
        "--network", "none", "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges", "--no-healthcheck", "--mount",
        `type=bind,source=${workspace},target=/workspace,bind-recursive=disabled`, "--workdir", "/workspace",
        "--entrypoint", "/bin/sh", image, "-c", command]);
  } catch (error) {
    // A timed-out create may have created a container, but it was never started.
    if (error.killed) await remove();
    throw new Error("Could not create terminal sandbox. Check the local Linux Docker engine and installed image.", { cause: error });
  }
  try {
    options.signal?.throwIfAborted();
    return await captureTerminal("docker", [...docker, "start", "--attach", name], options, remove);
  } finally {
    await remove();
  }
}

function terminalEnvironment() {
  const inherited = new Set([
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "HOME",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "LANG",
    "LC_ALL",
    "TERM",
    "COLORTERM",
    "NO_COLOR",
    "CI",
    "TZ",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
  ]);
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      inherited.has(key.toUpperCase()),
    ),
  );
}

function captureTerminal(executable, args, { cwd, signal, timeout, onOutput }, stopContainer) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      executable,
      args,
      {
        cwd,
        env: terminalEnvironment(),
        windowsHide: true,
        windowsVerbatimArguments: !stopContainer && process.platform === "win32",
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      },
    );
    let output = "",
      stopped = false,
      stopReason = "",
      settled = false;
    let treeCleanup;
    const kill = (reason) => {
      if (stopped) return;
      stopReason = reason;
      stopped = true;
      if (!child.pid) return;
      if (stopContainer) {
        treeCleanup = stopContainer().catch((error) => error).finally(() => child.kill());
        return;
      }
      if (process.platform === "win32") {
        if (child.exitCode !== null) return;
        treeCleanup = new Promise((done) => {
          execFile(
            "taskkill",
            ["/PID", String(child.pid), "/T", "/F"],
            { windowsHide: true },
            done,
          );
        });
      } else {
        // Descendants can still hold the pipes open after the shell exits.
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
    };
    const timer = setTimeout(() => kill("Command timed out."), Math.max(1000, Math.min(timeout, 300000)));
    const abort = () => kill("Command cancelled.");
    signal?.addEventListener("abort", abort, { once: true });
    const append = (text) => {
      const retained = text.slice(0, Math.max(0, 128000 - output.length));
      output += text;
      if (retained && onOutput) {
        try { onOutput(retained); }
        catch { kill("Command output consumer failed."); }
      }
      if (output.length > 128000) {
        output = output.slice(0, 128000);
        kill("Command output limit exceeded; retained first 128000 characters. Later output was not collected.");
      }
    };
    // Each pipe has independent UTF-8 framing; byte chunks can split a character.
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    child.stdout.on("data", (bytes) => append(stdoutDecoder.write(bytes)));
    child.stderr.on("data", (bytes) => append(stderrDecoder.write(bytes)));
    child.stdout.on("end", () => append(stdoutDecoder.end()));
    child.stderr.on("end", () => append(stderrDecoder.end()));
    const finish = async (error, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      await treeCleanup;
      if (error || stopped)
        reject(
          new Error(
            (stopped
              ? stopReason
              : "Command could not start.") +
              "\n" +
              output,
          ),
        );
      else resolve({ output, exitCode: code ?? 1 });
    };
    child.once("error", (e) => finish(e));
    child.once("close", (code) => finish(undefined, code));
  });
}
