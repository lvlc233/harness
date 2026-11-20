/**
 * 模型调用的最小协议：给一段提示，回一段文本。
 *
 * 不预设消息结构。需要对话材料的组织方式自己把材料映射到它。
 */
export type TextModel = (prompt: string, signal: AbortSignal) => Promise<string>;
