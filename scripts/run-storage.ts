import { readdir, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { HarnessRun } from "../src/domain/harness";
import { validRunRecord } from "./run-record";
import { MessageStore } from "./message-store";

export type RunStorageIssue = { file: string; runId: string; sessionId?: string; reason: string };
export type RunStorageLimits = { maxRecordBytes?: number; maxTotalBytes?: number };
const runFile = /^[a-f\d-]{36}\.json$/;

export function validateRunStorageLimits(value: unknown): asserts value is RunStorageLimits | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.entries(value).some(([key, limit]) => !["maxRecordBytes", "maxTotalBytes"].includes(key) ||
        typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1))
    throw new Error("Invalid runStorageLimits: byte limits must be positive safe integers");
}

/** Leave damaged records untouched for repair and keep unrelated sessions available. */
export async function readStoredRun(directory: string, name: string, maxRecordBytes?: number, cold = false): Promise<{ run: HarnessRun; refs?: string[]; messageIds?: string[] } | { issue: RunStorageIssue }> {
  const file = resolve(directory, name);
  if (maxRecordBytes !== undefined && (await stat(file)).size > maxRecordBytes)
    return { issue: { file, runId: name.slice(0, -5), reason: "运行记录超过 maxRecordBytes，原文件已保留；请调整配额后重启。" } };
  const text = await readFile(file, "utf8");
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { /* Report a syntax error without exposing record content. */ }
  const stored = parsed;
  if (cold && parsed && typeof parsed === "object") {
    const { transcriptRefs, transcriptMessageIds, ...metadata } = parsed as import("./message-store").StoredRun;
    if (Array.isArray(transcriptMessageIds) && new Set(transcriptMessageIds).size !== transcriptMessageIds.length)
      return { issue: { file, runId: name.slice(0, -5), sessionId: metadata.sessionId,
        reason: "消息索引包含重复 messageId，原文件已保留；请修复后重启。" } };
    if (Array.isArray(transcriptRefs) && transcriptRefs.every(ref => /^[a-f0-9]{64}$/.test(ref)) &&
        Array.isArray(transcriptMessageIds) && transcriptMessageIds.length === transcriptRefs.length &&
        transcriptMessageIds.every(id => typeof id === "string" && id.length > 0) &&
        new Set(transcriptMessageIds).size === transcriptMessageIds.length && validRunRecord(metadata) && metadata.id + ".json" === name)
      return { run: metadata, refs: transcriptRefs, messageIds: transcriptMessageIds };
  }
  try { parsed = await new MessageStore(directory).decode(parsed, maxRecordBytes); }
  catch { parsed = stored && typeof stored === "object" ? { ...stored, events: undefined } : stored; }
  if (validRunRecord(parsed) && parsed.id + ".json" === name) {
    if (maxRecordBytes !== undefined && Buffer.byteLength(JSON.stringify(parsed)) > maxRecordBytes)
      return { issue: { file, runId: parsed.id, sessionId: parsed.sessionId, reason: "运行记录超过 maxRecordBytes，原文件已保留；请调整配额后重启。" } };
    return { run: parsed };
  }
  const candidate = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as { sessionId?: unknown }).sessionId : undefined;
  const sessionId = typeof candidate === "string" && /^[a-f\d-]{36}$/.test(candidate) ? candidate : undefined;
  return { issue: { file, runId: name.slice(0, -5), sessionId,
    reason: "运行记录损坏，原文件已保留；请修复该记录后重启服务。" } };
}

/** The service serializes record publication. Accounting changes only after successful writes. */
export class RunStorageQuota {
  private sizes = new Map<string, number>();
  private total = 0;
  constructor(private directory: string, private limits: RunStorageLimits = {}) {
    validateRunStorageLimits(limits);
  }
  async initialize() {
    this.sizes.clear();
    this.total = 0;
    for (const name of await readdir(this.directory))
      if (runFile.test(name)) {
        const bytes = (await stat(resolve(this.directory, name))).size;
        this.sizes.set(name, bytes);
        this.total += bytes;
      }
    let messages: string[];
    try { messages = await readdir(resolve(this.directory, "messages")); }
    catch (error: any) { if (error.code !== "ENOENT") throw error; messages = []; }
    for (const name of messages) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const key = "messages/" + name;
      const bytes = (await stat(resolve(this.directory, key))).size;
      this.sizes.set(key, bytes);
      this.total += bytes;
    }
  }
  assert(name: string, text: string) {
    const size = Buffer.byteLength(text);
    this.assertRecord(text);
    const total = this.total - (this.sizes.get(name) ?? 0) + size;
    if (this.limits.maxTotalBytes !== undefined && total > this.limits.maxTotalBytes)
      throw new Error("运行记录存储超过 runStorageLimits.maxTotalBytes，原有记录已保留。");
  }
  assertRecord(text: string) {
    if (this.limits.maxRecordBytes !== undefined && Buffer.byteLength(text) > this.limits.maxRecordBytes)
      throw new Error("运行记录超过 runStorageLimits.maxRecordBytes，原有记录已保留。");
  }
  assertBatch(records: { name: string; text: string }[], deleted: string[] = []) {
    let total = this.total;
    for (const name of deleted) total -= this.sizes.get(name) ?? 0;
    for (const { name, text } of records) {
      this.assertRecord(text);
      total += Buffer.byteLength(text) - (this.sizes.get(name) ?? 0);
    }
    if (this.limits.maxTotalBytes !== undefined && total > this.limits.maxTotalBytes)
      throw new Error("运行记录存储超过 runStorageLimits.maxTotalBytes，原有记录已保留。");
  }
  published(name: string, text: string) {
    const size = Buffer.byteLength(text);
    this.total += size - (this.sizes.get(name) ?? 0);
    this.sizes.set(name, size);
  }
  deleted(name: string) {
    this.total -= this.sizes.get(name) ?? 0;
    this.sizes.delete(name);
  }
}
