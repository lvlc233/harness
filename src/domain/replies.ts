import type { Message } from "./types";

export type ReplyGroup = { root: string; messages: Message[]; latest: Message };

/** Explicit alternatives only. Independent assistant messages are never guessed to be retries. */
export function replyGroups(messages: Message[]): Map<string, ReplyGroup> {
  const originals = new Map(
    messages.map((message, index) => [message.id, { message, index }]),
  );
  const groups = new Map<string, ReplyGroup>();
  messages.forEach((message, index) => {
    const original =
      message.regenerationOf && originals.get(message.regenerationOf);
    if (
      !original ||
      original.index >= index ||
      original.message.role !== "assistant" ||
      original.message.request ||
      original.message.regenerationOf ||
      message.role !== "assistant" ||
      message.request
    )
      return;
    const group = groups.get(original.message.id) ?? {
      root: original.message.id,
      messages: [original.message],
      latest: original.message,
    };
    group.messages.push(message);
    group.latest = message;
    groups.set(group.root, group);
  });
  return new Map(
    [...groups.values()].flatMap((group) =>
      group.messages.map((message) => [message.id, group] as const),
    ),
  );
}

export function latestReplies(messages: Message[]): Message[] {
  if (!messages.some((message) => message.regenerationOf)) return messages;
  const groups = replyGroups(messages);
  const chosen = new Set(
    [...new Set(groups.values())].map(
      (group) =>
        [...group.messages]
          .reverse()
          .find(
            (message) =>
              message.content.trim() ||
              message.references?.length ||
              message.attachments?.length,
          )?.id ?? group.latest.id,
    ),
  );
  return messages
    .filter((message) => !groups.has(message.id) || chosen.has(message.id))
    .map((message) =>
      message.regenerationOf
        ? { ...message, regenerationOf: undefined }
        : message,
    );
}

export function validReplyLinks(messages: Message[]): boolean {
  const earlier = new Map<
    string,
    { message: Message; question: string | undefined }
  >();
  let question: string | undefined;
  for (const message of messages) {
    if (message.role === "user") question = message.id;
    if (message.regenerationOf) {
      const original = earlier.get(message.regenerationOf);
      if (
        !original ||
        !question ||
        original.question !== question ||
        original.message.role !== "assistant" ||
        original.message.request ||
        original.message.regenerationOf ||
        message.role !== "assistant" ||
        message.request
      )
        return false;
    }
    earlier.set(message.id, { message, question });
  }
  return true;
}
