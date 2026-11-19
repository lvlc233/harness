import { isAbsolute } from "node:path";
import { validRequest } from "../contract/protocol-validation";
import { isReasoningEffort, type HarnessRun, type RunMessage } from "../contract/harness";
import { projectMessage } from "../contract/message-projection";
import { validTokenEstimate, validTokenUsage } from "../contract/usage";

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string";
const id = (value: unknown): value is string =>
  text(value) && value.length > 0 && value.length <= 256;
const number = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const member = (value: unknown, values: string[]) =>
  text(value) && values.includes(value);
const runStatuses = ["queued", "running", "waiting", "completed", "failed", "stopped", "interrupted"];
function validChannels(value: unknown) {
  if (value === undefined) return true;
  return object(value) && member(value.terminal, ["host", "docker"]) &&
    value.files === "host-workspace" && value.webFetch === "host-public-network" &&
    Array.isArray(value.mcp) && value.mcp.every(server => object(server) && id(server.name) &&
      member(server.transport, ["stdio", "docker", "http", "sse"]) &&
      server.execution === (server.transport === "docker" ? "docker" :
        server.transport === "stdio" ? "host" : "remote"));
}
function validReplay(value: Record<string, unknown>) {
  if (value.responsesReplay === undefined) return true;
  const replay = value.responsesReplay;
  if (value.role !== "assistant" || !object(replay) || !id(replay.provider) || !id(replay.model) || !Array.isArray(replay.output)) return false;
  const content: string[] = [];
  const calls: object[] = [];
  for (const item of replay.output) {
    if (!object(item)) return false;
    if (item.type === "reasoning") {
      if (!id(item.id) || !Array.isArray(item.summary) || !item.summary.every(part => object(part) && part.type === "summary_text" && text(part.text)) ||
          (item.encrypted_content !== undefined && !text(item.encrypted_content))) return false;
    } else if (item.type === "message") {
      if (item.role !== "assistant" || item.status !== "completed" || !Array.isArray(item.content)) return false;
      for (const part of item.content) {
        if (!object(part)) return false;
        if (part.type === "output_text" && text(part.text)) content.push(part.text);
        else if (part.type === "refusal" && text(part.refusal)) content.push(part.refusal);
        else return false;
      }
    } else if (item.type === "function_call") {
      if (!id(item.call_id) || !id(item.name) || !text(item.arguments)) return false;
      calls.push({ id: item.call_id, type: "function", function: { name: item.name, arguments: item.arguments } });
    } else return false;
  }
  const projected = projectMessage(value as RunMessage);
  return content.join("") === (projected.content ?? "") && JSON.stringify(calls) === JSON.stringify(projected.tool_calls ?? []);
}

function message(value: unknown) {
  return (
    object(value) &&
    (value.generation === undefined || (value.role === "assistant" && object(value.generation) && id(value.generation.provider) && id(value.generation.model) && member(value.generation.protocol, ["responses", "chat-completions", "anthropic-messages"]))) &&
    (value.stopReason === undefined || (value.role === "assistant" && id(value.stopReason))) &&
    validReplay(value) &&
    (value.messageId === undefined || id(value.messageId)) &&
    (value.attemptId === undefined || id(value.attemptId)) &&
    (value.createdAt === undefined || number(value.createdAt)) &&
    (value.sourceRunId === undefined || id(value.sourceRunId)) &&
    (value.parts === undefined || (Array.isArray(value.parts) && value.parts.length > 0 && value.parts.length <= 256 &&
      value.parts.every(part => object(part) && (
        (part.type === "text" && text(part.text)) ||
        (part.type === "attachment" && /^[a-f0-9]{64}$/.test(String(part.outputId)) && id(part.name) && id(part.mediaType)) ||
        (part.type === "tool-call" && value.role === "assistant" && id(part.callId) && id(part.name) && text(part.arguments)) ||
        (part.type === "tool-result" && value.role === "tool" && id(part.callId) && text(part.text))
      )) && (value.role !== "tool" || value.parts.filter(part => part.type === "tool-result").length === 1))) &&
    member(value.role, ["system", "user", "assistant", "tool"]) &&
    (value.content === null || text(value.content)) &&
    (value.parts === undefined || (() => {
      const projected = projectMessage(value as RunMessage);
      return (value.content === null || value.content === projected.content) &&
        (value.tool_calls === undefined || JSON.stringify(value.tool_calls) === JSON.stringify(projected.tool_calls)) &&
        (value.tool_call_id === undefined || value.tool_call_id === projected.tool_call_id);
    })()) &&
    (value.origin === undefined || value.origin === "host") &&
    (value.compactedContext === undefined || (value.role === "user" && value.origin === "host" &&
      text(value.content) && value.content.trim().length > 0 && value.content.length <= 128000 &&
      object(value.compactedContext) && Number.isSafeInteger(value.compactedContext.keepMessages) &&
      (value.compactedContext.firstKeptMessageId === undefined || id(value.compactedContext.firstKeptMessageId)) &&
      (value.compactedContext.keepMessages as number) > 0)) &&
    (value.usage === undefined || validTokenUsage(value.usage)) &&
    (value.estimatedUsage === undefined || (value.role === "assistant" && value.usage === undefined && validTokenEstimate(value.estimatedUsage))) &&
    (value.role !== "tool" || id(value.tool_call_id) || (Array.isArray(value.parts) && value.parts.some(part => object(part) && part.type === "tool-result"))) &&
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
  if (value.type === "text" || value.type === "reasoning") return text(value.text) &&
    (value.attemptId === undefined || id(value.attemptId)) && (value.messageId === undefined || id(value.messageId)) &&
    (value.deltaIndex === undefined || (Number.isSafeInteger(value.deltaIndex) && (value.deltaIndex as number) >= 0));
  if (value.type === "message") return id(value.attemptId) && id(value.messageId) &&
    member(value.status, ["started", "completed", "failed", "cancelled"]) && (value.text === undefined || text(value.text));
  if (value.type === "error") return text(value.message);
  if (value.type === "state") return (value.from === null || member(value.from, runStatuses)) &&
    member(value.to, runStatuses) && (value.reason === undefined || text(value.reason));
  if (value.type === "request") return validRequest(value.request);
  return (
    value.type === "activity" &&
    text(value.label) &&
    text(value.detail) &&
    (value.callId === undefined || id(value.callId)) &&
    (value.toolName === undefined || id(value.toolName)) &&
    (value.durationMs === undefined || number(value.durationMs)) &&
    (value.spanId === undefined || id(value.spanId)) &&
    (value.parentSpanId === undefined || id(value.parentSpanId)) &&
    (value.errorCode === undefined || id(value.errorCode)) &&
    (value.attemptId === undefined || id(value.attemptId)) &&
    (value.messageId === undefined || id(value.messageId)) &&
    member(value.status, ["running", "done", "error", "unknown"])
  );
}
export function validRunRecord(value: unknown): value is HarnessRun {
  return (
    object(value) &&
    (value.clientRequestOperation === undefined || (object(value.clientRequestOperation) && member(value.clientRequestOperation.type, ["resume", "fork", "retry", "compact"]) && id(value.clientRequestOperation.sourceRunId))) &&
    (value.sessionOrder === undefined || (Number.isSafeInteger(value.sessionOrder) && (value.sessionOrder as number) > 0)) &&
    text(value.id) &&
    (value.mode === undefined || member(value.mode, ["execute", "plan"])) &&
    (value.title === undefined || (text(value.title) && value.title.trim().length > 0 && value.title.length <= 200)) &&
    (value.schemaVersion === undefined || value.schemaVersion === 1) &&
    (value.forkMessageIndex === undefined || (Number.isSafeInteger(value.forkMessageIndex) && (value.forkMessageIndex as number) >= 0 && text(value.resumedFrom))) &&
    (value.metadata === undefined || (object(value.metadata) &&
      (value.metadata.executionPolicy === undefined || (object(value.metadata.executionPolicy) &&
        member(value.metadata.executionPolicy.mode, ["execute", "plan"]) && value.metadata.executionPolicy.osSandbox === false &&
        (value.metadata.executionPolicy.terminalBackend === undefined || member(value.metadata.executionPolicy.terminalBackend, ["host", "docker"])) &&
        validChannels(value.metadata.executionPolicy.channels) &&
        object(value.metadata.executionPolicy.toolPolicy) && Object.values(value.metadata.executionPolicy.toolPolicy).every(policy => member(policy, ["ask", "deny"])) &&
        (value.metadata.executionPolicy.profile === undefined || id(value.metadata.executionPolicy.profile)))) &&
      [value.metadata.harnessVersion, value.metadata.provider, value.metadata.nodeVersion, value.metadata.platform].every(id) &&
      (value.metadata.gitHead === undefined || (text(value.metadata.gitHead) && /^[a-f\d]{40,64}$/.test(value.metadata.gitHead))))) &&
    /^[a-f\d-]{36}$/.test(value.id) &&
    (value.sessionId === undefined ||
      (text(value.sessionId) && /^[a-f\d-]{36}$/.test(value.sessionId))) &&
    (value.clientRequestId === undefined || (text(value.clientRequestId) && value.clientRequestId.trim().length > 0 && value.clientRequestId.length <= 200)) &&
    (value.clientRequestSessionId === undefined || (value.clientRequestId !== undefined && text(value.clientRequestSessionId) && /^[a-f\d-]{36}$/.test(value.clientRequestSessionId))) &&
    id(value.workspaceId) &&
    id(value.boxId) &&
    text(value.cwd) &&
    isAbsolute(value.cwd) &&
    id(value.model) &&
    member(value.permission, ["ask", "workspace", "full"]) &&
    text(value.prompt) &&
    member(value.status, runStatuses) &&
    number(value.createdAt) &&
    (value.outputSchema === undefined || (object(value.outputSchema) &&
      Buffer.byteLength(JSON.stringify(value.outputSchema)) <= 128 * 1024)) &&
    (value.reasoningEffort === undefined || isReasoningEffort(value.reasoningEffort)) &&
    (value.primaryRoute === undefined || (text(value.primaryRoute) && /^[a-z][a-z0-9_-]{0,63}$/.test(value.primaryRoute))) &&
    (value.delegatedFrom === undefined || id(value.delegatedFrom)) &&
    (value.delegationRole === undefined || (id(value.delegatedFrom) &&
      typeof value.delegationRole === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value.delegationRole))) &&
    (value.delegationBudget === undefined || (id(value.delegatedFrom) && object(value.delegationBudget) &&
      (value.delegationBudget.maxTokens === undefined || (Number.isSafeInteger(value.delegationBudget.maxTokens) && (value.delegationBudget.maxTokens as number) > 0)) &&
      (value.delegationBudget.maxCostUsd === undefined || (number(value.delegationBudget.maxCostUsd) && (value.delegationBudget.maxCostUsd as number) > 0)))) &&
    (value.goal === undefined || (object(value.goal) && id(value.goal.id) &&
      (value.goal.automatic === undefined || value.goal.automatic === true) &&
      (value.goal.maxTokens === undefined || (Number.isSafeInteger(value.goal.maxTokens) && (value.goal.maxTokens as number) > 0)) &&
      (value.goal.maxCostUsd === undefined || (number(value.goal.maxCostUsd) && (value.goal.maxCostUsd as number) > 0)) &&
      Number.isSafeInteger(value.goal.round) && (value.goal.round as number) > 0 &&
      Number.isSafeInteger(value.goal.revision) && (value.goal.revision as number) > 0)) &&
    (value.compactOnly === undefined || value.compactOnly === true) &&
    (value.importedFrom === undefined || id(value.importedFrom)) &&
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
      (Array.isArray(value.transcript) && value.transcript.every(message) &&
        new Set(value.transcript.filter(item => item.messageId !== undefined)
          .map(item => item.messageId)).size ===
          value.transcript.filter(item => item.messageId !== undefined).length)) &&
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
            member(instruction.status, ["queued", "delivered", "rejected", "withdrawn"]),
        ))) &&
    (value.resumedFrom === undefined ||
      (text(value.resumedFrom) && /^[a-f\d-]{36}$/.test(value.resumedFrom)))
  );
}
