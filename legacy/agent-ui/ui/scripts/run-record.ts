import { isAbsolute } from "node:path";
import { validRequest } from "../src/domain/validation";
import type { HarnessRun } from "../src/domain/harness";

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string";
const id = (value: unknown): value is string =>
  text(value) && value.length > 0 && value.length <= 256;
const number = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const member = (value: unknown, values: string[]) =>
  text(value) && values.includes(value);
function message(value: unknown) {
  return (
    object(value) &&
    member(value.role, ["system", "user", "assistant", "tool"]) &&
    (value.content === null || text(value.content)) &&
    (value.role !== "tool" || id(value.tool_call_id)) &&
    (value.instructionId === undefined ||
      (value.role === "user" && id(value.instructionId))) &&
    (value.tool_calls === undefined ||
      (value.role === "assistant" &&
        Array.isArray(value.tool_calls) &&
        value.tool_calls.length <= 64 &&
        value.tool_calls.every(
          (call) =>
            object(call) &&
            id(call.id) &&
            call.type === "function" &&
            object(call.function) &&
            id(call.function.name) &&
            text(call.function.arguments),
        )))
  );
}
function event(value: unknown) {
  if (!object(value)) return false;
  if (value.type === "done") return true;
  if (value.type === "run") return id(value.id);
  if (value.type === "text") return text(value.text);
  if (value.type === "error") return text(value.message);
  if (value.type === "request") return validRequest(value.request);
  return (
    value.type === "activity" &&
    text(value.label) &&
    text(value.detail) &&
    member(value.status, ["running", "done", "error"])
  );
}
export function validRunRecord(value: unknown): value is HarnessRun {
  return (
    object(value) &&
    text(value.id) &&
    /^[a-f\d-]{36}$/.test(value.id) &&
    id(value.workspaceId) &&
    id(value.boxId) &&
    text(value.cwd) &&
    isAbsolute(value.cwd) &&
    id(value.model) &&
    member(value.permission, ["ask", "workspace", "full"]) &&
    text(value.prompt) &&
    member(value.status, [
      "queued",
      "running",
      "waiting",
      "completed",
      "failed",
      "stopped",
      "interrupted",
    ]) &&
    number(value.createdAt) &&
    number(value.updatedAt) &&
    Array.isArray(value.events) &&
    value.events.every(
      (row, index) =>
        object(row) &&
        row.seq === index + 1 &&
        number(row.time) &&
        event(row.event),
    ) &&
    (value.transcript === undefined ||
      (Array.isArray(value.transcript) && value.transcript.every(message))) &&
    (value.capabilities === undefined ||
      (object(value.capabilities) &&
        typeof value.capabilities.steering === "boolean")) &&
    (value.steering === undefined ||
      (Array.isArray(value.steering) &&
        value.steering.every(
          (instruction) =>
            object(instruction) &&
            id(instruction.id) &&
            text(instruction.text) &&
            instruction.text.length <= 32000 &&
            number(instruction.queuedAt) &&
            member(instruction.status, ["queued", "delivered", "rejected"]),
        ))) &&
    (value.resumedFrom === undefined ||
      (text(value.resumedFrom) && /^[a-f\d-]{36}$/.test(value.resumedFrom)))
  );
}
