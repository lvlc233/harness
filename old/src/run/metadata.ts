import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { harnessVersion } from "../shared/version";
import type { HarnessRun } from "../contract/harness";

export async function runMetadata(cwd: string, provider: string): Promise<NonNullable<HarnessRun["metadata"]>> {
  const metadata: NonNullable<HarnessRun["metadata"]> = {
    harnessVersion, provider, nodeVersion: process.version, platform: process.platform,
  };
  try {
    const { stdout } = await promisify(execFile)("git", ["rev-parse", "--verify", "HEAD"], { cwd, timeout: 2000, maxBuffer: 4096, windowsHide: true });
    const sha = stdout.trim();
    if (/^[a-f\d]{40,64}$/.test(sha)) metadata.gitHead = sha;
  } catch { /* Git metadata is optional for non-repository projects. */ }
  return metadata;
}
