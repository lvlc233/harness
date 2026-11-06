import { spawn, execFile } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

/** Host execution, not an OS sandbox. The calling tool must obtain explicit approval. */
export function runTerminal(command, { cwd, signal, timeout = 60000, onOutput }) {
  signal?.throwIfAborted();
  if (typeof command !== "string" || !command.trim() || command.length > 12000)
    throw new Error("Invalid command");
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
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      inherited.has(key.toUpperCase()),
    ),
  );
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.platform === "win32"
        ? process.env.ComSpec || "C:/Windows/System32/cmd.exe"
        : "/bin/bash",
      process.platform === "win32"
        ? ["/d", "/s", "/c", `"${command}"`]
        : ["--noprofile", "--norc", "-c", command],
      {
        cwd,
        env,
        windowsHide: true,
        windowsVerbatimArguments: process.platform === "win32",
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
