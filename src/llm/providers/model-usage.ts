/** 模型用量的观察类型。解析由各协议自己做。 */
export type ModelUsage = Readonly<{
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}>;

/** 流式文字的观察端。只用于展示，不参与工具执行。 */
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
