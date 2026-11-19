export const dockerTerminalContext: string;
export function dockerHost(): string[];
export function dockerCommand(host: string[], args: string[]): Promise<{ stdout: string; stderr: string }>;
export function checkTerminalSandbox(image?: string): Promise<
  "not-configured" | "engine-unavailable" | "non-linux-engine" | "image-missing" | "non-linux-image" | "ready"
>;
export function recoverTerminalSandboxes(owner: string): Promise<void>;
export type TerminalSandboxLimits = { cpus?: number; memoryMiB?: number; pids?: number };
export function terminalSandboxLimits(value?: unknown): Required<TerminalSandboxLimits>;

export function runTerminal(
  command: string,
  options: { cwd: string; signal?: AbortSignal; timeout?: number; onOutput?: (text: string) => void; sandboxImage?: string; sandboxOwner?: string; sandboxLimits?: TerminalSandboxLimits; protectedPaths?: string[] },
): Promise<{ output: string; exitCode: number }>;
