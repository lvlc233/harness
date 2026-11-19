export type AgentToolCall = Readonly<{ id: string; name: string; input: unknown }>;

export type AgentToolCalls = Readonly<{
  type: "tool-calls";
  calls: readonly [AgentToolCall, ...AgentToolCall[]];
}>;

export type AgentDecision<Output> =
  | Readonly<{ type: "final"; value: Output }>
  | AgentToolCalls;

export type AgentMessage<Input> =
  | Readonly<{ role: "user"; content: Input }>
  | Readonly<{ role: "assistant"; content: AgentToolCalls }>
  | Readonly<{ role: "tool"; callId: string; content: unknown }>;

export type AgentLoopOptions<Input, Output> = {
  maxSteps: number;
  generate(
    messages: readonly AgentMessage<Input>[],
    signal: AbortSignal,
  ): Promise<AgentDecision<Output>>;
  executeTool(call: AgentToolCall, signal: AbortSignal): Promise<unknown>;
};

export function createAgentLoop<Input, Output>({
  maxSteps, generate, executeTool,
}: AgentLoopOptions<Input, Output>) {
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) {
    throw new RangeError("maxSteps must be a positive safe integer");
  }

  return async (input: Input, { signal }: { signal: AbortSignal }): Promise<Output> => {
    const messages: AgentMessage<Input>[] = [{ role: "user", content: input }];
    for (let step = 0; step < maxSteps; step++) {
      signal.throwIfAborted();
      const decision = await generate(messages.slice(), signal);
      signal.throwIfAborted();
      if (decision.type === "final") return decision.value;
      if (step + 1 === maxSteps) break;

      messages.push({ role: "assistant", content: decision });
      for (const call of decision.calls) {
        signal.throwIfAborted();
        const content = await executeTool(call, signal);
        signal.throwIfAborted();
        messages.push({ role: "tool", callId: call.id, content });
      }
    }
    throw new Error(`Agent loop reached its limit of ${maxSteps} model calls`);
  };
}
