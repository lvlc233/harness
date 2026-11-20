/**
 * 把对话模型收成"给提示、回文本"的一次调用，给不带对话材料的 loop 用。
 *
 * 它是一次性的：没有历史、没有工具。需要历史或工具的组织方式自己用 projection。
 */
import type { TextModel } from "../../contract/model";
import type { ConversationModel } from "./projection";

export function createTextModel(model: ConversationModel): TextModel {
  return async (prompt, signal) => {
    const response = await model.send(
      model.codec.request([model.codec.user(prompt)], []),
      signal,
    );
    signal.throwIfAborted();
    const turn = model.codec.decode(response);
    if (turn.type !== "final") throw new Error("This step expects text, but the model asked for a tool");
    return turn.value;
  };
}
