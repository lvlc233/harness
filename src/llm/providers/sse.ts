import { createParser } from "eventsource-parser";

const maximumStreamBytes = 8 * 1024 * 1024;

/** 读取供应商共用的 SSE 帧。协议读取器负责解释事件及判断整轮何时完成。 */
export async function readModelEvents(
  body: ReadableStream<Uint8Array>,
  onData: (data: string) => boolean | void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let stopped = false;
  const parser = createParser({
    onEvent({ data }) {
      // 一个传输块可能在协议结束事件之后还有其他 SSE 帧。
      if (!stopped && data) stopped = onData(data) === false;
    },
  });

  try {
    while (!stopped) {
      const { value, done } = await reader.read();
      if (done) {
        // 未由空行结束的帧不参与工具调用。
        parser.feed(decoder.decode());
        return;
      }
      bytes += value.byteLength;
      if (bytes > maximumStreamBytes) throw new Error("Model stream exceeds 8 MiB");
      parser.feed(decoder.decode(value, { stream: true }));
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
