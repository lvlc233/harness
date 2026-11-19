import { resolve } from "node:path";
import type { HarnessRun } from "../contract/harness";
import type { RuntimeOptions } from "../contract/runtime";
import { atomicFileWrite } from "../shared/atomic-file";
import { MessageStore } from "./message-store";
import { validRunRecord } from "./record";
import { RunStorageQuota, type RunStorageIssue } from "./storage";

export type ColdRun = { refs: string[]; messageIds: string[] };

/**
 * 运行事实的落盘层：记录先写入这里，才对外可见。
 * 持有内存索引、消息分片与容量配额，负责把一份运行原子写入 records 目录。
 */
export class RunStore {
  readonly runs = new Map<string, HarnessRun>();
  readonly cold = new Map<string, ColdRun>();
  readonly durableSequences = new Map<string, number>();
  readonly storageIssues: RunStorageIssue[] = [];
  readonly quota: RunStorageQuota;
  readonly messages: MessageStore;
  storageFailed = false;
  private saving: Promise<void> = Promise.resolve();
  private pendingSaves = new Map<string, Promise<void>>();

  constructor(
    readonly directory: string,
    private options: RuntimeOptions,
    private abortLive: (reason: Error) => void,
  ) {
    this.quota = new RunStorageQuota(directory, options.runStorageLimits);
    this.messages = new MessageStore(directory, this.quota);
  }

  /** Storage is a shared resource: callers wait on this chain instead of their own. */
  flush() {
    return this.saving;
  }

  /** Any caller may extend the write chain; its failure still stops live runs. */
  chain(task: Promise<unknown>) {
    this.saving = Promise.resolve(task).catch(() => {}).then(() => {});
  }

  fail(reason: Error) {
    this.storageFailed = true;
    this.abortLive(reason);
  }

  attachColdTranscript(run: HarnessRun) {
    Object.defineProperty(run, "transcript", {
      enumerable: true, configurable: true,
      get: () => {
        const cold = this.cold.get(run.id)!;
        try {
          const transcript = this.messages.readMessages(cold.refs, this.options.runStorageLimits?.maxRecordBytes);
          const restored = { ...this.metadata(run), transcript };
          if (!validRunRecord(restored)) throw new Error("Invalid stored transcript");
          this.quota.assertRecord(JSON.stringify(restored));
          this.cold.delete(run.id);
          Object.defineProperty(run, "transcript", { value: transcript, writable: true, enumerable: true, configurable: true });
          return transcript;
        } catch (error) {
          this.storageIssues.push({ file: run.id + ".json", runId: run.id, sessionId: run.sessionId, reason: "Stored transcript is unavailable or damaged" });
          throw error;
        }
      },
    });
  }

  metadata(run: HarnessRun) {
    const descriptors = Object.getOwnPropertyDescriptors(run);
    delete descriptors.transcript;
    return Object.defineProperties({}, descriptors) as HarnessRun;
  }

  persist(run: HarnessRun): Promise<void> {
    const pending = this.pendingSaves.get(run.id);
    if (pending) return pending;
    // Calls queued before this writer's turn share its latest snapshot. Once
    // writing starts, later changes get their own turn and durability promise.
    const task = this.saving.then(async () => {
      this.pendingSaves.delete(run.id);
      if (this.storageFailed) throw new Error("运行记录保存失败，执行已停止。");
      const sequence = run.events.length;
      const record = structuredClone(run);
      this.quota.assertRecord(JSON.stringify(record));
      const snapshot = JSON.stringify(await this.messages.encode(record));
      this.quota.assert(run.id + ".json", snapshot);
      await atomicFileWrite(resolve(this.directory, run.id + ".json"), snapshot);
      this.quota.published(run.id + ".json", snapshot);
      this.messages.published(run.id);
      this.durableSequences.set(run.id, sequence);
    }).catch(error => {
      this.fail(new Error("运行记录保存失败，执行已停止。"));
      throw error;
    });
    this.pendingSaves.set(run.id, task);
    this.saving = task.catch(() => {});
    return task;
  }
}
