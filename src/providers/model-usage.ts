export type ModelUsage = Readonly<{
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}>;

export type ModelStreamObserver = Readonly<{
  onText?: (delta: string) => void;
  onReasoning?: (delta: string) => void;
}>;

/** 模型在输出上限处截断。已收到的文字供观察，整轮不能用于工具执行。 */
export class PartialModelError extends Error {
  constructor(message: string, readonly partialText: string, readonly usage?: ModelUsage) {
    super(message);
    this.name = "PartialModelError";
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** OpenAI 的缓存和推理 token 已包含在对应的输入与输出总量中。 */
function openAIUsage(
  input: unknown, output: unknown, total: unknown, cached: unknown, reasoning: unknown,
): ModelUsage | undefined {
  if (!count(input) || !count(output) || !count(total)) return;
  return {
    inputTokens: input, outputTokens: output, totalTokens: total,
    ...(count(cached) && cached <= input ? { cacheReadTokens: cached } : {}),
    ...(count(reasoning) && reasoning <= output ? { reasoningTokens: reasoning } : {}),
  };
}

export function readResponsesUsage(response: unknown): ModelUsage | undefined {
  const usage = record(record(response).usage);
  return openAIUsage(usage.input_tokens, usage.output_tokens, usage.total_tokens,
    record(usage.input_tokens_details).cached_tokens, record(usage.output_tokens_details).reasoning_tokens);
}

export function readChatUsage(response: unknown): ModelUsage | undefined {
  const usage = record(record(response).usage);
  return openAIUsage(usage.prompt_tokens, usage.completion_tokens, usage.total_tokens,
    record(usage.prompt_tokens_details).cached_tokens, record(usage.completion_tokens_details).reasoning_tokens);
}

/** Anthropic 分别报告普通、缓存读取与缓存写入的输入 token。 */
export function readMessagesUsage(response: unknown): ModelUsage | undefined {
  const usage = record(record(response).usage);
  const { input_tokens: input, output_tokens: output } = usage;
  const cached = usage.cache_read_input_tokens ?? 0;
  const written = usage.cache_creation_input_tokens ?? 0;
  if (!count(input) || !count(output) || !count(cached) || !count(written)) return;
  const inputTokens = input + cached + written;
  const totalTokens = inputTokens + output;
  if (!count(totalTokens)) return;
  return {
    inputTokens, outputTokens: output, totalTokens,
    ...(usage.cache_read_input_tokens != null ? { cacheReadTokens: cached } : {}),
    ...(usage.cache_creation_input_tokens != null ? { cacheWriteTokens: written } : {}),
  };
}
