// The detached supervisor owns the shell and cleans it up when Harness IPC closes.
import { spawn, execFile } from "node:child_process";
const [executable, ...args] = process.argv.slice(2);
const shell = spawn(executable, args, {
  stdio: ["ignore", "inherit", "inherit"],
  windowsHide: true,
  windowsVerbatimArguments: process.platform === "win32",
});
let stopping = false;
process.on("disconnect", () => {
  if (stopping) return;
  stopping = true;
  if (process.platform === "win32") {
    execFile("taskkill", ["/PID", String(shell.pid), "/T", "/F"],
      { windowsHide: true, timeout: 2000 }, () => process.exit(1));
  } else {
    // The shell inherits the supervisor's process group.
    try { process.kill(-process.pid, "SIGKILL"); } catch { process.exit(1); }
  }
});
shell.once("error", error => {
  process.send?.({ type: "start-error", message: error.message });
  process.exit(1);
});
shell.once("exit", code => process.exit(code ?? 1));
