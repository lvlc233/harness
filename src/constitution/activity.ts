/**
 * 活动记录的读写端。
 *
 * 一次运行的活动独立于材料：材料是组织方式的历史，活动是这次运行做过什么。
 */
import type { Activity } from "../contract/activity";

export type ActivityJournal = Readonly<{
  append(activity: Activity): Promise<void>;
  read(runId: string): Promise<readonly Activity[]>;
}>;
