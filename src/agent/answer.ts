/**
 * 第二个模式：只看历史，不调工具。
 *
 * 它的样子和上一个大不一样：一轮只问一次模型，不给工具，模型想调工具就明说不行。
 * 存在的意义是证明"模式"不是一个模式的别名——同一段历史，换一种做法接上去。
 */
import type { Plugin } from "../harness/assembly";
import type { Model } from "../providers/contract";
import type { Models } from "../providers/plugin";
import { itemsOf, turnIsOpen } from "../storage/session";
import type { Storage } from "../storage/plugin";
import type { Agent, TurnResult } from "./mode";

export type AnswerModeOptions = Readonly<{
  /** 这个模式的名字，写进每一条日志。 */
  name: string;
  provider: string;
  model: string;
  instructions?: string;
  /** 每次请求的输出上限；有的协议不给就拒绝请求。 */
  maxOutputTokens?: number;
}>;

export function answerMode(options: AnswerModeOptions): Plugin {
  if (!options.name.trim()) throw new TypeError("模式需要名字");
  if (!options.provider.trim()) throw new TypeError("模式需要模型来源");
  if (!options.model.trim()) throw new TypeError("模式需要模型名");

  return {
    needs: ["models", "storage"],
    install(host) {
      const models = host.get<Models>("models");
      const storage = host.get<Storage>("storage");
      if (!models) throw new Error("供应商能力还没有挂上");
      if (!storage) throw new Error("存储能力还没有挂上");

      const model: Model = models.open(options.provider, options.model);

      const agent: Agent = {
        async turn(session, input, signal, observer) {
          if (!input.trim()) return { type: "error", message: "输入是空的" };

          const fail = async (message: string): Promise<TurnResult> => {
            await session.append({ kind: "error", message }, options.name);
            return { type: "error", message };
          };

          // 上一轮没落定就不再开一轮。
          if (turnIsOpen(await session.events()))
            return { type: "error", message: "上一轮还没落定，先别开新的" };

          await session.append({ kind: "turn" }, options.name);
          await session.append({ kind: "item", item: { kind: "text", from: "outside", text: input } }, options.name);
          const items = itemsOf(await session.events());

          let reply;
          try {
            reply = await model.ask({
              ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
              ...(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens }),
              items,
            }, signal, observer);
          } catch (error) {
            if (signal.aborted) {
              await session.append({ kind: "interrupt" }, options.name);
              return { type: "cancelled" };
            }
            return await fail(error instanceof Error ? error.message : String(error));
          }

          if (reply.usage) await session.append({ kind: "usage", usage: reply.usage }, options.name);
          if (reply.kind !== "final") return await fail("这个模式不调工具");

          await session.append({ kind: "item", item: { kind: "text", from: "agent", text: reply.text } }, options.name);
          return { type: "final", text: reply.text };
        },
      };

      host.provide("agent", agent);
    },
  };
}
