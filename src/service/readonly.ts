/**
 * 只读 harness：只能查记录、做审计，不能发起运行。
 *
 * 用同一个 createHarness，换一个会抛错的组织方式——不另写一套读记录的逻辑。
 */
import type { ActivityJournal } from "../constitution/activity";
import type { Memory } from "../constitution/memory";
import type { RunJournalPort } from "../constitution/journal";
import { createHarness } from "./harness";

export function createReadOnlyHarness<Material, Input, Output, Request = null>(ports: {
  store: Memory<Material>;
  journal: RunJournalPort<Input | undefined, Output, Request>;
  activities?: ActivityJournal;
}) {
  return createHarness<Material, Input, Output, Request, never>({
    ...ports,
    organize: () => {
      throw new Error("This harness can only read records");
    },
  });
}
