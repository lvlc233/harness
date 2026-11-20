/**
 * 把活动记录端接成每次运行一个记录器。
 *
 * runId 在这里绑定一次，共用机制只负责递一条活动过来。
 */
import { randomUUID } from "node:crypto";
import type { ActivityDraft, ActivityRecorder } from "../contract/activity";
import type { ActivityJournal } from "../constitution/activity";

export function createActivityRecorder(journal: ActivityJournal, runId: string): ActivityRecorder {
  return {
    async record(draft: ActivityDraft) {
      await journal.append({ id: randomUUID(), runId, ...draft });
    },
  };
}
