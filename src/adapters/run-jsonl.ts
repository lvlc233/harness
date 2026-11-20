/**
 * 运行状态的 JSON Lines 实现：每次运行一个文件，一行一条状态。
 *
 * 状态记录是运行的事实：重启后靠它回答"跑过哪些运行、各自怎么结束的"。
 */
import { mkdir, open, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { RunSnapshot } from "../contract/run";
import type { RunJournalPort } from "../constitution/journal";

const idPattern = /^[a-zA-Z0-9_-]{1,128}$/;

export function createJsonlRunJournal<Input, Output, Request>(
  directory: string,
): RunJournalPort<Input, Output, Request> {
  const queues = new Map<string, Promise<unknown>>();
  const pathOf = (runId: string) => {
    if (!idPattern.test(runId)) throw new Error("Invalid run id");
    return join(directory, `${runId}.jsonl`);
  };
  const serial = (path: string, task: () => Promise<void>) => {
    const previous = queues.get(path) ?? Promise.resolve();
    const next = previous.then(task);
    queues.set(path, next.then(() => {}, () => {}));
    return next;
  };

  return {
    async append(record) {
      const path = pathOf(record.id);
      await serial(path, async () => {
        await mkdir(directory, { recursive: true });
        const handle = await open(path, "a");
        try {
          await handle.writeFile(JSON.stringify(record) + "\n", "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
      });
    },
    async read(runId) {
      let text: string;
      try {
        text = await readFile(pathOf(runId), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
      const states: RunSnapshot<Input, Output, Request>[] = [];
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        states.push(JSON.parse(line) as RunSnapshot<Input, Output, Request>);
      }
      return states;
    },
    async list() {
      let names: string[];
      try {
        names = await readdir(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
      return names.filter(name => name.endsWith(".jsonl")).map(name => name.slice(0, -".jsonl".length));
    },
  };
}
