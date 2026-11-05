export function runTerminal(
  command: string,
  options: { cwd: string; signal?: AbortSignal; timeout?: number },
): Promise<{ output: string; exitCode: number }>;
