import type { HostEvent } from "./protocol";

export type MessageStreamState = {
  attemptId: string;
  messageId: string;
  status: "started" | "completed" | "failed" | "cancelled";
  text: string;
  reasoning: string;
};

/** Replaying durable events or reconnecting never appends the same delta twice. */
export class MessageStream {
  private attempts = new Map<string, { state: MessageStreamState; nextIndex: number; deltas: Map<number, { type: "text" | "reasoning"; text: string }> }>();

  accept(event: HostEvent): MessageStreamState | undefined {
    if (event.type !== "message" && event.type !== "text" && event.type !== "reasoning") return;
    if (!event.attemptId || !event.messageId) return;
    let entry = this.attempts.get(event.attemptId);
    if (!entry) {
      entry = { state: { attemptId: event.attemptId, messageId: event.messageId, status: "started", text: "", reasoning: "" }, nextIndex: 0, deltas: new Map() };
      this.attempts.set(event.attemptId, entry);
    }
    if (entry.state.messageId !== event.messageId || entry.state.status !== "started") return { ...entry.state };
    if (event.type === "message") {
      entry.state.status = event.status;
      if (event.text !== undefined) entry.state.text = event.text;
    } else if (event.deltaIndex !== undefined && event.deltaIndex >= entry.nextIndex) {
      entry.deltas.set(event.deltaIndex, { type: event.type, text: event.text });
      while (entry.deltas.has(entry.nextIndex)) {
        const delta = entry.deltas.get(entry.nextIndex)!;
        entry.state[delta.type === "text" ? "text" : "reasoning"] += delta.text;
        entry.deltas.delete(entry.nextIndex++);
      }
    }
    return { ...entry.state };
  }
}
