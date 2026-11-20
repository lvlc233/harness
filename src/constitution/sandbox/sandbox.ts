/**
 * 执行位置：命令在哪里、以什么隔离程度运行。
 *
 * 这一层只描述形状；具体怎么隔离（Docker、子进程、远端）是实现。
 */

/** 一次命令执行的结果。 */
export type SandboxResult = Readonly<{ stdout: string; stderr: string; exitCode: number }>;

/** 在受控环境里执行一条命令。 */
export type Sandbox = Readonly<{
  run(args: readonly string[], signal?: AbortSignal): Promise<SandboxResult>;
}>;
