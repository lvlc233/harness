import { readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { HarnessRun, RunMessage } from "../contract/harness";
import { atomicFileWrite } from "../shared/atomic-file";
import type { RunStorageQuota } from "./storage";
import { withFileLock } from "../shared/file-locks";

const objectName = /^[a-f0-9]{64}\.json$/;
export type StoredRun = Omit<HarnessRun, "transcript"> & { transcriptRefs?: string[]; transcriptMessageIds?: string[] };

/** Immutable message versions let independent runs share history safely. */
export class MessageStore {
  private staged = new Map<string, Set<string>>();
  constructor(private directory: string, private quota?: RunStorageQuota) {}

  async encode(run: HarnessRun, enforceQuota = true): Promise<StoredRun> {
    return withFileLock(resolve(this.directory, "messages"), () => this.encodeMessages(run, enforceQuota));
  }

  published(runId: string) { this.staged.delete(runId); }

  private async encodeMessages(run: HarnessRun, enforceQuota: boolean): Promise<StoredRun> {
    const { transcript, ...record } = run;
    if (transcript === undefined) return record;
    await mkdir(resolve(this.directory, "messages"), { recursive: true });
    const refs: string[] = [];
    const staged = this.staged.get(run.id) ?? new Set<string>();
    this.staged.set(run.id, staged);
    for (const message of transcript) {
      const text = JSON.stringify(message);
      const hash = createHash("sha256").update(text).digest("hex");
      staged.add(hash + ".json");
      const name = "messages/" + hash + ".json";
      const file = resolve(this.directory, name);
      try { await stat(file); }
      catch (error: any) {
        if (error.code !== "ENOENT") throw error;
        if (enforceQuota) this.quota?.assert(name, text);
        await atomicFileWrite(file, text);
        this.quota?.published(name, text);
      }
      refs.push(hash);
    }
    return { ...record, transcriptRefs: refs, transcriptMessageIds: transcript.map(message => message.messageId ?? "") };
  }

  async decode(value: unknown, maxRecordBytes?: number): Promise<unknown> {
    if (!value || typeof value !== "object" || !("transcriptRefs" in value)) return value;
    const { transcriptRefs, transcriptMessageIds: _ids, ...record } = value as StoredRun;
    if ("transcript" in record || !Array.isArray(transcriptRefs) ||
        !transcriptRefs.every(ref => typeof ref === "string" && /^[a-f0-9]{64}$/.test(ref)))
      throw new Error("Invalid message references");
    const transcript: RunMessage[] = [];
    let bytes = 0;
    for (const ref of transcriptRefs) {
      const file = resolve(this.directory, "messages", ref + ".json");
      bytes += (await stat(file)).size;
      if (maxRecordBytes !== undefined && bytes > maxRecordBytes) throw new Error("Stored messages exceed maxRecordBytes");
      const text = await readFile(file, "utf8");
      if (createHash("sha256").update(text).digest("hex") !== ref)
        throw new Error("Stored message content does not match its reference");
      transcript.push(JSON.parse(text));
    }
    return { ...record, transcript };
  }

  readMessages(refs: string[], maxBytes?: number): RunMessage[] {
    let bytes = 0;
    return refs.map(ref => {
      if (!/^[a-f0-9]{64}$/.test(ref)) throw new Error("Invalid message reference");
      const file = resolve(this.directory, "messages", ref + ".json");
      bytes += statSync(file).size;
      if (maxBytes !== undefined && bytes > maxBytes) throw new Error("Stored messages exceed maxRecordBytes");
      const text = readFileSync(file, "utf8");
      if (createHash("sha256").update(text).digest("hex") !== ref) throw new Error("Stored message content does not match its reference");
      return JSON.parse(text) as RunMessage;
    });
  }

  /** Invoke after a metadata transaction completes, while publication is serialized. */
  async collectUnreferenced() {
    return withFileLock(resolve(this.directory, "messages"), () => this.collectObjects());
  }

  private async collectObjects() {
    const retained = new Set<string>();
    for (const refs of this.staged.values()) for (const ref of refs) retained.add(ref);
    for (const name of await readdir(this.directory)) {
      if (!/^[a-f\d-]{36}\.json$/.test(name)) continue;
      let record;
      try { record = JSON.parse(await readFile(resolve(this.directory, name), "utf8")); }
      catch { return; }
      if (!record || typeof record !== "object" ||
          (record.transcriptRefs !== undefined && (!Array.isArray(record.transcriptRefs) ||
            !record.transcriptRefs.every((ref: unknown) => typeof ref === "string" && /^[a-f0-9]{64}$/.test(ref))))) return;
      for (const ref of record.transcriptRefs ?? []) retained.add(ref + ".json");
    }
    const directory = resolve(this.directory, "messages");
    let names: string[];
    try { names = await readdir(directory); }
    catch (error: any) { if (error.code === "ENOENT") return; throw error; }
    for (const name of names) {
      if (!objectName.test(name) || retained.has(name)) continue;
      await rm(resolve(directory, name));
      this.quota?.deleted("messages/" + name);
    }
  }
}
