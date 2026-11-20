/**
 * 运行记录的读写端。
 *
 * 内核只负责写；读与列举供续接、列表和回查使用。一次运行的权威事实只在这里。
 */
import type { RunSnapshot } from "../contract/run";

export type RunJournalPort<Input, Output, Request> = Readonly<{
  append(record: RunSnapshot<Input, Output, Request>): Promise<void>;
  read(runId: string): Promise<readonly RunSnapshot<Input, Output, Request>[]>;
  list(): Promise<readonly string[]>;
}>;
