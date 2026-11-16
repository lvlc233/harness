export const dockerTerminalContext: string;
export function recoverTerminalSandboxes(owner: string): Promise<void>;
export type TerminalSandboxLimits = { cpus?: number; memoryMiB?: number; pids?: number };
export function terminalSandboxLimits(value?: unknown): Required<TerminalSandboxLimits>;

export function runTerminal(
  command: string,
  options: { cwd: string; signal?: AbortSignal; timeout?: number; onOutput?: (text: string) => void; sandboxImage?: string; sandboxOwner?: string; sandboxLimits?: TerminalSandboxLimits; protectedPaths?: string[] },
): Promise<{ output: string; exitCode: number }>;
