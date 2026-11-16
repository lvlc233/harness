export function recoverTerminalSandboxes(owner: string): Promise<void>;

export function runTerminal(
  command: string,
  options: { cwd: string; signal?: AbortSignal; timeout?: number; onOutput?: (text: string) => void; sandboxImage?: string; sandboxOwner?: string; protectedPaths?: string[] },
): Promise<{ output: string; exitCode: number }>;
