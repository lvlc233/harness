export function runTerminal(
  command: string,
  options: { cwd: string; signal?: AbortSignal; timeout?: number; onOutput?: (text: string) => void },
): Promise<{ output: string; exitCode: number }>;
