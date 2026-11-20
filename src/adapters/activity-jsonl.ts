/**
 * 活动记录的 JSON Lines 实现：每次运行一个文件，一行一条活动。
 *
 * 活动只追加、不改写；读回按写入顺序。
 */
import { mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Activity } from "../contract/activity";
import type { ActivityJournal } from "../constitution/activity";

const idPattern = /^[a-zA-Z0-9_-]{1,128}$/;

export function createJsonlActivities(directory: string): ActivityJournal {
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
    async append(activity) {
      const path = pathOf(activity.runId);
      await serial(path, async () => {
        await mkdir(directory, { recursive: true });
        const handle = await open(path, "a");
        try {
          await handle.writeFile(JSON.stringify(activity) + "\n", "utf8");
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
      const activities: Activity[] = [];
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        activities.push(JSON.parse(line) as Activity);
      }
      return activities;
    },
  };
}
