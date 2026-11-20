/**
 * 拼上下文：发给模型的条目，和折过的那段摘要。
 *
 * 折叠只影响发给模型的东西；日志一条不删。折出来的摘要作为一条 fold 记录存着，
 * 下一次拼上下文时用它换掉折叠边界之前的条目。
 */
import type { Model, ModelItem } from "../providers/contract";
import type { Session, SessionEvent } from "../storage/session";

export type FoldOptions = Readonly<{
  /** 不超过这么多字符就不折。 */
  foldAfter: number;
  /** 最近这么多条条目不动。 */
  keepRecent: number;
  /** 写日志时用的模式名。 */
  mode: string;
}>;

export type Context = Readonly<{
  summary?: string;
  items: ModelItem[];
}>;

/** 一条条目写成给摘要看的一行。 */
export function lineOf(item: ModelItem): string {  switch (item.kind) {
    case "text":
      return `${item.from === "outside" ? "人" : "agent"}：${item.text}`;
    case "tool-call":
      return `agent 要调 ${item.call.name}：${JSON.stringify(item.call.input)}`;
    case "tool-result":
      return `${item.call.name} 返回：${typeof item.value === "string" ? item.value : JSON.stringify(item.value)}`;
    case "native":
      return "";
  }
}

/** 这条记录是不是一次工具结果。 */
function isToolResult(event: SessionEvent): boolean {
  return event.kind === "item" && event.item.kind === "tool-result";
}

/** 按日志拼出这次请求：最后一次折叠的摘要 + 它之后的条目。 */
export function contextOf(events: readonly SessionEvent[]): Context {  const last = events.filter(event => event.kind === "fold").at(-1);
  const through = last?.through ?? -1;
  const items = events
    .filter(event => event.kind === "item" && event.seq > through)
    .map(event => (event as Extract<SessionEvent, { kind: "item" }>).item);

  // 折叠线可能正好落在一次调用和它的结果之间；剩下孤零零的结果不发给模型。
  let start = 0;
  while (start < items.length && items[start].kind === "tool-result") start++;

  return { ...(last === undefined ? {} : { summary: last.summary }), items: items.slice(start) };
}

/** 这次请求大概多长：要发出去的条目 + 摘要，按字符算，不需要分词器。 */
export function sizeOf(context: Context): number {
  return (context.summary?.length ?? 0) + wireSize(context.items);
}

/** 这一串要发出去的东西有多大；续接片段也算，里面可能很大。 */
export function wireSize(items: readonly ModelItem[]): number {
  return items.reduce((total, item) => total + JSON.stringify(item).length, 0);
}

/** 把边界之前的东西压成一段；不值得折就返回 undefined。 */
export async function fold(
  session: Session,
  model: Model,
  options: FoldOptions,
  signal: AbortSignal,
): Promise<string | undefined> {
  const events = await session.events();
  const last = events.filter(event => event.kind === "fold").at(-1);
  const through = last?.through ?? -1;
  const items = events.filter(event => event.kind === "item" && event.seq > through);

  if (items.length <= options.keepRecent) return undefined;

  // 折叠不能把一次工具调用和它的结果拆开：留下的第一条如果是工具结果，
  // 就把它前面那次调用一起留下；实在留不下（调用本来就在折叠线之外），
  // 就把这条孤零零的结果扔掉。
  let split = items.length - options.keepRecent;
  while (split > 0 && split < items.length && isToolResult(items[split])) split--;
  while (split < items.length && isToolResult(items[split])) split++;
  if (split === 0) return undefined;

  const dropping = items.slice(0, split);
  const cut = dropping.at(-1)!.seq;
  const text = dropping.map(event => lineOf((event as Extract<SessionEvent, { kind: "item" }>).item))
    .filter(line => line.length > 0)
    .join("\n");
  if (!text) return undefined;

  const reply = await model.ask({
    instructions: "把下面的记录压成一段要点：做过什么、得了什么结论、还有什么没做完。只写要点，不要寒暄。",
    items: [{
      kind: "text",
      from: "outside",
      text: last === undefined ? text : `${last.summary}\n\n${text}`,
    }],
  }, signal);

  if (reply.usage) await session.append({ kind: "usage", usage: reply.usage }, options.mode);
  if (reply.kind !== "final") return undefined;

  await session.append({ kind: "fold", through: cut, summary: reply.text }, options.mode);
  return reply.text;
}

/** 够长了就折一次；折了返回新的上下文，没折返回 undefined。 */
export async function foldIfNeeded(
  session: Session,
  model: Model,
  options: FoldOptions,
  signal: AbortSignal,
): Promise<Context | undefined> {
  const context = contextOf(await session.events());
  if (sizeOf(context) <= options.foldAfter) return undefined;
  const summary = await fold(session, model, options, signal);
  return summary === undefined ? undefined : contextOf(await session.events());
}
