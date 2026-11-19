import type { ToolCall } from "./loop";
import { PublicRuntimeError } from "../contract/runtime";

export function validateToolCallIdentities(calls: readonly ToolCall[]) {
  const ids = new Set<string>();
  for (const call of calls) {
    if (!call.id.trim() || !call.function.name.trim() || ids.has(call.id)) {
      throw new PublicRuntimeError("Model response has invalid or duplicate tool call identifiers");
    }
    ids.add(call.id);
  }
}
