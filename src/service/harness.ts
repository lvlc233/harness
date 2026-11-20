/**
 * 装配：把组织方式、运行记录与存储接成一个可用的 harness。
 *
 * 这里不认识材料——它只知道运行、记录和作用域。材料是什么由组织方式决定。
 */
import { randomUUID } from "node:crypto";
import type { Organization } from "../contract/organization";
import type { MemoryRecord } from "../contract/record";
import type { RunSnapshot, RunStatus } from "../contract/run";
import type { Memory } from "../constitution/memory";
import type { RunJournalPort } from "../constitution/journal";
import { Run } from "../kernel/run";

export type HarnessOptions<Material, Input, Output> = Readonly<{
  store: Memory<Material>;
  journal: RunJournalPort<Input | undefined, Output, null>;
  organize: Organization<Material, Input, Output>;
}>;

export type HarnessResult<Output> = Readonly<{
  runId: string;
  /** 材料所在的作用域；同一作用域下接着跑就是同一段会话。 */
  scopeId: string;
  status: RunStatus;
  output?: Output;
}>;

export type HarnessRunSummary<Input> = Readonly<{ id: string; status: RunStatus; input?: Input }>;

export type HarnessScopeSummary = Readonly<{ id: string; records: number; runs: number }>;

export function createHarness<Material, Input, Output>({ store, journal, organize }: HarnessOptions<Material, Input, Output>) {
  const finish = (
    runId: string,
    scopeId: string,
    snapshot: RunSnapshot<Input | undefined, Output, null>,
  ): HarnessResult<Output> => ({
    runId,
    scopeId,
    status: snapshot.status,
    ...(snapshot.status === "completed" ? { output: snapshot.output } : {}),
  });

  const start = async (
    runId: string,
    input: Input | undefined,
    scopeId: string,
    material: readonly Material[],
  ): Promise<HarnessResult<Output>> => {
    const append = (item: Material) => store.append({ scope: "session", scopeId, runId, material: item });
    const execute = organize(material, append);
    const run = await Run.create<Input | undefined, Output, null, never>(runId, input, { journal, execute });
    return finish(runId, scopeId, await run.start());
  };

  const runs = async (): Promise<readonly HarnessRunSummary<Input>[]> => {
    const summaries: HarnessRunSummary<Input>[] = [];
    for (const id of await journal.list()) {
      const states = await journal.read(id);
      const last = states[states.length - 1];
      if (!last) continue;
      summaries.push({ id, status: last.status, ...(last.input !== undefined ? { input: last.input } : {}) });
    }
    return summaries.sort((left, right) => left.id.localeCompare(right.id));
  };

  const scopes = async (): Promise<readonly HarnessScopeSummary[]> => {
    const summaries: HarnessScopeSummary[] = [];
    for (const id of await store.list("session")) {
      const records = await store.read("session", id);
      summaries.push({ id, records: records.length, runs: new Set(records.map(record => record.runId)).size });
    }
    return summaries.sort((left, right) => left.id.localeCompare(right.id));
  };

  return {
    /** 开始一次运行。给了作用域就接着那段材料走。 */
    async run(input: Input, options: { scope?: string } = {}): Promise<HarnessResult<Output>> {
      const scopeId = options.scope ?? randomUUID();
      const material = (await store.read("session", scopeId)).map(record => record.material);
      return start(randomUUID(), input, scopeId, material);
    },

    /** 从记录恢复：读出材料、起一次新运行。旧记录不改写。 */
    async resume(runId: string): Promise<HarnessResult<Output>> {
      const states = await journal.read(runId);
      const last = states[states.length - 1];
      if (!last) throw new Error(`Unknown run: ${runId}`);
      // 完成和取消都不该再续；失败与中断可以。
      if (last.status === "completed" || last.status === "cancelled") {
        throw new Error(`Run ${runId} already ended: ${last.status}`);
      }
      for (const scopeId of await store.list("session")) {
        const records = await store.read("session", scopeId);
        if (records.some(record => record.runId === runId)) {
          return start(randomUUID(), undefined, scopeId, records.map(record => record.material));
        }
      }
      // 一条材料都没写过：什么都没发生，按原输入重来。
      return start(randomUUID(), last.input, randomUUID(), []);
    },

    runs,
    scopes,

    /** 一次运行写下的材料。审计在记录上做，执行路径里不做。 */
    async records(runId: string): Promise<readonly MemoryRecord<Material>[]> {
      for (const scopeId of await store.list("session")) {
        const records = await store.read("session", scopeId);
        if (records.some(record => record.runId === runId)) {
          return records.filter(record => record.runId === runId);
        }
      }
      return [];
    },

    /** 读一次运行的状态序列。 */
    show(runId: string): Promise<readonly RunSnapshot<Input | undefined, Output, null>[]> {
      return journal.read(runId);
    },
  };
}
