import type { HostEvent } from "../src/domain/types";
import type { RunMessage } from "../src/domain/harness";
/** Only controlled diagnostics may cross into persistent/UI errors. */
export class PublicRuntimeError extends Error {}
export type RuntimeOptions = {
  cwd: string;
  provider: string;
  model: string;
  env: NodeJS.ProcessEnv;
  executable?: string;
  args?: string[];
  harness?: boolean;
  permission?: "ask" | "workspace" | "full";
  sessionId?: string;
  history?: RunMessage[];
  maxConcurrentRuns?: number;
  maxQueuedRuns?: number;
  runTimeoutMs?: number;
  supportsSteering?: boolean;
};
export type RuntimeFactory = (
  options: RuntimeOptions,
  checkpoint?: (messages: RunMessage[]) => Promise<void>,
) => AgentRuntime;
export interface AgentRuntime {
  steer?(text: string, id?: string): Promise<void>;
  run(
    prompt: string,
    emit: (event: HostEvent) => void,
    signal: AbortSignal,
  ): Promise<void>;
  stop(): Promise<void>;
  respond(
    id: string,
    response: { decision?: string; answers?: Record<string, string> },
  ): Promise<void>;
}
