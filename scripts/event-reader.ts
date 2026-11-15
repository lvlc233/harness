import { setTimeout as delay } from "node:timers/promises";
import type { RunEvent } from "../src/domain/harness";
import { serviceFetch } from "./service-fetch";

export async function readRunEvents(url: string, signal: AbortSignal, emit: (row: RunEvent) => void) {
  let last = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    signal.throwIfAborted();
    const target = new URL(url); target.searchParams.set("after", String(last));
    try {
      const response = await serviceFetch(target, { signal });
      if (!response.ok || !response.body) throw new Error("Unable to read run events");
      const decoder = new TextDecoder();
      let pending = "";
      const consume = (line: string) => {
        if (line.length > 1024 * 1024) throw new Error("Run event exceeds 1 MiB");
        if (!line.trim()) return false;
        const row: RunEvent = JSON.parse(line);
        if (!Number.isSafeInteger(row.seq) || row.seq < 1 || !row.event) throw new Error("Invalid run event");
        if (row.seq <= last) return false;
        if (row.seq !== last + 1) throw new Error("Run event sequence gap");
        emit(row); last = row.seq;
        return row.event.type === "done";
      };
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        pending += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
          if (consume(line)) return;
        }
        if (pending.length > 1024 * 1024) throw new Error("Run event exceeds 1 MiB");
      }
      pending += decoder.decode();
      if (pending.trim() && consume(pending)) return;
    } catch (error) {
      signal.throwIfAborted();
      if (attempt === 3) throw error;
    }
    if (attempt < 3) await delay(100 * 2 ** attempt, undefined, { signal });
  }
  throw new Error("Event stream disconnected before completion after reconnect attempts");
}
