/**
 * 把活动记录挂到两个共用机制上：模型调用和工具调用。
 *
 * loop 只负责把手上的记录器交给它们；活动记什么、记成什么样由这里定。
 */
import type { ActivityRecorder } from "../contract/activity";
import type { TextModel } from "../contract/model";
import { recordOperation } from "../tools/activity";
import type { ConversationModel } from "./conversation/projection";

/** 给"给提示、回文本"的模型套上活动记录。 */
export function withTextActivity(model: TextModel, recorder?: ActivityRecorder): TextModel {
  if (!recorder) return model;
  return (prompt, signal) => recordOperation(recorder, "model", () => model(prompt, signal));
}

/** 给对话模型套上活动记录。 */
export function withModelActivity(model: ConversationModel, recorder?: ActivityRecorder): ConversationModel {
  if (!recorder) return model;
  return {
    codec: model.codec,
    send: (request, signal) => recordOperation(recorder, "model", () => model.send(request, signal)),
  };
}
