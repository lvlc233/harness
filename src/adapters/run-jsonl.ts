/**
 * 运行状态的 JSON Lines 实现：每次运行一个文件，一行一条状态。
 *
 * 状态记录是运行的事实：重启后靠它回答"跑过哪些运行、各自怎么结束的"。
 * `verify` 只看记录本身（序号、终态、id），不看材料内容。
 */
import { mkdir, open, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { RUN_TRANSITIONS, type RunSnapshot } from "../contract/run";
import type { RunJournalPort } from "../constitution/journal";

const idPattern = /^[a-zA-Z0-9_-]{1,128}$/;

export type JournalIssue = Readonly<{
  code: "id_mismatch" | "sequence_gap" | "state_after_terminal";
  sequence: number;
}>;

/** 一次运行的记录自检结果。内容无关，任何组织方式的运行都适用。 */
export type JournalCheck = Readonly<{
  runId: string;
  states: number;
  terminal: boolean;
  issues: readonly JournalIssue[];
}>;

export type JsonlRunJournal<Input, Output, Request> = RunJournalPort<Input, Output, Request> & Readonly<{
  verify(runId: string): Promise<JournalCheck>;
}>;

const isTerminal = (status: keyof typeof RUN_TRANSITIONS) => RUN_TRANSITIONS[status].length === 0;

export function createJsonlRunJournal<Input, Output, Request>(
  directory: string,
): JsonlRunJournal<Input, Output, Request> {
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

  const read = async (runId: string): Promise<readonly RunSnapshot<Input, Output, Request>[]> => {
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
    read,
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
    async verify(runId) {
      const states = await read(runId);
      const issues: JournalIssue[] = [];
      states.forEach((state, position) => {
        const expected = position === 0 ? 0 : states[position - 1]!.sequence + 1;
        if (state.sequence !== expected) issues.push({ code: "sequence_gap", sequence: state.sequence });
        if (state.id !== runId) issues.push({ code: "id_mismatch", sequence: state.sequence });
        const previous = states[position - 1];
        if (previous && isTerminal(previous.status)) {
          issues.push({ code: "state_after_terminal", sequence: state.sequence });
        }
      });
      const last = states[states.length - 1];
      return {
        runId,
        states: states.length,
        terminal: last !== undefined && isTerminal(last.status),
        issues,
      };
    },
  };
}
