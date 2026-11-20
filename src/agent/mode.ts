/**
 * 一个模式：把一轮做完。
 *
 * 它不碰界面、不碰配置；它只做这些事：从会话日志读这一轮之前的东西，
 * 带着工具声明问模型，把模型要的调用交给工具注册表跑，结果写回日志，
 * 没有结论就再来一次。
 */
import type { Plugin } from "../harness/assembly";
import type { Model, ModelItem } from "../providers/contract";
import type { Models } from "../providers/plugin";
import type { ModelStreamObserver } from "../providers/model-usage";
import type { SkillRegistry } from "../skills/skill";
import type { Session } from "../storage/session";
import { turnIsOpen } from "../storage/session";
import type { Storage } from "../storage/plugin";
import type { ToolRegistry } from "../tools/registry";
import { contextOf, foldIfNeeded, sizeOf } from "./context";

export type TurnResult =
  | Readonly<{ type: "final"; text: string }>
  /** 被打断：不是失败，是有人让它停下。 */
  | Readonly<{ type: "cancelled" }>
  | Readonly<{ type: "error"; message: string }>;

export type Agent = Readonly<{
  /** 在这个会话里走一轮。给了 observer 就边跑边报文字增量。 */
  turn(
    session: Session,
    input: string,
    signal: AbortSignal,
    observer?: ModelStreamObserver,
  ): Promise<TurnResult>;
}>;

export type AgentModeOptions = Readonly<{
  /** 这个模式的名字，写进每一条日志。 */
  name: string;
  provider: string;
  model: string;
  instructions?: string;
  /** 一次运行里最多问几次模型。 */
  maxSteps?: number;
  /** 每次请求的输出上限；有的协议不给就拒绝请求。 */
  maxOutputTokens?: number;
  /** 发给模型的条目超过这么多字符就先折一次。 */
  foldAfter?: number;
  /** 折叠时最近这么多条条目不动。 */
  keepRecent?: number;
}>;

function checkOptions(options: AgentModeOptions): AgentModeOptions {
  if (!options.name.trim()) throw new TypeError("模式需要名字");
  if (!options.provider.trim()) throw new TypeError("模式需要模型来源");
  if (!options.model.trim()) throw new TypeError("模式需要模型名");
  const maxSteps = options.maxSteps ?? 8;
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) throw new RangeError("maxSteps 必须是正整数");
  const foldAfter = options.foldAfter ?? 20000;
  if (!Number.isSafeInteger(foldAfter) || foldAfter < 1) throw new RangeError("foldAfter 必须是正整数");
  const keepRecent = options.keepRecent ?? 8;
  if (!Number.isSafeInteger(keepRecent) || keepRecent < 1) throw new RangeError("keepRecent 必须是正整数");
  return { ...options, maxSteps, foldAfter, keepRecent };
}

/** 指令位：模式自己的话 + 折叠摘要 + 当前有哪些 skill。 */
function instructionsFor(skills: SkillRegistry, base?: string, summary?: string): string | undefined {
  const list = skills.list();
  const parts = [
    base,
    summary === undefined ? undefined : `之前做过的事（摘要）：\n${summary}`,
    list.length > 0
      ? `可用的 skill：\n${list.map(skill => `- ${skill.name}：${skill.description}`).join("\n")}\n要用哪一份，调 read_skill 取正文。`
      : undefined,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

export function agentMode(options: AgentModeOptions): Plugin {
  const settings = checkOptions(options);

  return {
    needs: ["models", "tools", "storage", "skills"],
    install(host) {
      const models = host.get<Models>("models");
      const tools = host.get<ToolRegistry>("tools");
      const storage = host.get<Storage>("storage");
      const skills = host.get<SkillRegistry>("skills");
      if (!models) throw new Error("供应商能力还没有挂上");
      if (!tools) throw new Error("工具能力还没有挂上");
      if (!storage) throw new Error("存储能力还没有挂上");
      if (!skills) throw new Error("skill 能力还没有挂上");

      const model: Model = models.open(settings.provider, settings.model);
      const name = settings.name;
      const maxSteps = settings.maxSteps!;

      const agent: Agent = {
        async turn(session, input, signal, observer) {
          if (!input.trim()) return { type: "error", message: "输入是空的" };

          const fail = async (message: string): Promise<TurnResult> => {
            await session.append({ kind: "error", message }, name);
            return { type: "error", message };
          };

          // 上一轮没落定就不再开一轮：日志里一条没收尾的 turn 说明它还在跑或者崩了。
          if (turnIsOpen(await session.events()))
            return { type: "error", message: "上一轮还没落定，先别开新的" };

          await session.append({ kind: "turn" }, name);
          const said: ModelItem = { kind: "text", from: "outside", text: input };
          await session.append({ kind: "item", item: said }, name);

          try {
            // 够长就先折一次；折叠只改发给模型的，日志一条不删。
            const options = {
              foldAfter: settings.foldAfter!,
              keepRecent: settings.keepRecent!,
              mode: name,
            };
            let context = (await foldIfNeeded(session, model, options, signal)) ?? contextOf(await session.events());
            let wire = [...context.items];

            for (let step = 0; step < maxSteps; step++) {
              signal.throwIfAborted();

              // 轮内也会变长：工具结果堆起来就折，并把只在内存里的续接片段丢掉。
              if (sizeOf({ items: wire }) > settings.foldAfter!) {
                context = (await foldIfNeeded(session, model, options, signal)) ?? contextOf(await session.events());
                wire = [...context.items];
              }

              const instructions = instructionsFor(skills, settings.instructions, context.summary);
              const reply = await model.ask({
                ...(instructions === undefined ? {} : { instructions }),
                ...(settings.maxOutputTokens === undefined ? {} : { maxOutputTokens: settings.maxOutputTokens }),
                items: wire,
                tools: tools.declare(),
              }, signal, observer);

              if (reply.usage) await session.append({ kind: "usage", usage: reply.usage }, name);

              if (reply.kind === "final") {
                const answered: ModelItem = { kind: "text", from: "agent", text: reply.text };
                await session.append({ kind: "item", item: answered }, name);
                return { type: "final", text: reply.text };
              }

              // 续接片段只有当前协议懂，留在这一轮里；日志里存中性的条目。
              if (reply.continuation.length > 0) wire.push(...reply.continuation);
              else wire.push(...reply.calls.map(call => ({ kind: "tool-call" as const, call })));

              for (const call of reply.calls) {
                const outcome = await tools.call(call, signal);
                await session.append({ kind: "item", item: { kind: "tool-call", call } }, name);
                const result: ModelItem = {
                  kind: "tool-result",
                  call,
                  value: outcome.type === "ok" ? outcome.value : outcome.message,
                };
                await session.append({ kind: "item", item: result }, name);
                wire.push(result);
              }
            }
            return await fail(`这一轮问了 ${maxSteps} 次模型还没有结论`);
          } catch (error) {
            if (signal.aborted) {
              await session.append({ kind: "interrupt" }, name);
              return { type: "cancelled" };
            }
            return await fail(error instanceof Error ? error.message : String(error));
          }
        },
      };

      host.provide("agent", agent);
    },
  };
}
