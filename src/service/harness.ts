/**
 * 装配：把组织方式、运行记录、作用域与存储接成一个可用的 harness。
 *
 * 这里不认识材料——它只知道运行、记录、作用域和归属。材料是什么由组织方式决定。
 * 运行可以在同一进程里被观察、回答和取消；跨进程的接口留给产品自己接。
 */
import { randomUUID } from "node:crypto";
import type { Activity } from "../contract/activity";
import type { MemoryRecord } from "../contract/record";
import type { RunSnapshot, RunStatus } from "../contract/run";
import type { ActivityJournal } from "../constitution/activity";
import type { Memory } from "../constitution/memory";
import type { RunJournalPort } from "../constitution/journal";
import type { Organization } from "../constitution/organization";
import type { Scope, ScopeStore } from "../constitution/scope";
import { Run } from "../kernel/run";
import { createActivityRecorder } from "./activity";

export type HarnessOptions<Material, Input, Output, Request, Response> = Readonly<{
  /** harness 定义的名字；作用域记它，说明这段材料归谁。 */
  name: string;
  /** 组织方式的名字：写进每条记录，续跑和写入时用来判断材料是不是它写的。 */
  organization: string;
  store: Memory<Material>;
  journal: RunJournalPort<Input | undefined, Output, Request>;
  scopes: ScopeStore;
  organize: Organization<Material, Input, Output, Request, Response>;
  /** 活动记录端；不传就不记。它不认识材料。 */
  activities?: ActivityJournal;
}>;

export type HarnessResult<Output> = Readonly<{
  runId: string;
  /** 材料所在的作用域；同一作用域下接着跑就是同一段会话。 */
  scopeId: string;
  status: RunStatus;
  output?: Output;
}>;

/** 一次已经开始的运行。 */
export type HarnessRun<Output> = Readonly<{
  runId: string;
  scopeId: string;
  done: Promise<HarnessResult<Output>>;
}>;

export type HarnessState<Input, Output, Request> = RunSnapshot<Input | undefined, Output, Request>;

/** 一个作用域实例：归属、组织方式、创建时间和现在有多少材料、跑过多少次。 */
export type HarnessInstance = Scope & Readonly<{ records: number; runs: number }>;

export type HarnessRunSummary<Input> = Readonly<{
  id: string;
  status: RunStatus;
  input?: Input;
  organization?: string;
  scope?: string;
}>;

export function createHarness<Material, Input, Output, Request = null, Response = never>({
  name, organization, store, journal, scopes, organize, activities: activityJournal,
}: HarnessOptions<Material, Input, Output, Request, Response>) {
  if (!name.trim()) throw new Error("A harness needs a name");
  if (!organization.trim()) throw new Error("A harness needs the name of its organization");
  type Snapshot = HarnessState<Input, Output, Request>;
  type Live = Run<Input | undefined, Output, Request, Response>;
  /** 本进程里还在跑的运行。跨进程要另做接口。 */
  const live = new Map<string, Live>();
  const watchers = new Map<string, Set<(state: Snapshot) => void>>();

  const notify = (state: Snapshot) => {
    for (const listener of watchers.get(state.id) ?? []) listener(state);
  };

  // 先落盘再通知：看得到的状态不会比记录里的多。
  const journalFor = {
    async append(state: Snapshot) {
      await journal.append(state);
      notify(state);
    },
  };

  const finish = (runId: string, scopeId: string, state: Snapshot): HarnessResult<Output> => ({
    runId,
    scopeId,
    status: state.status,
    ...(state.status === "completed" ? { output: state.output } : {}),
  });

  const create = async (
    runId: string,
    input: Input | undefined,
    scopeId: string,
    material: readonly Material[],
    parent?: string,
  ): Promise<Live> => {
    const append = (item: Material) => store.append({ scope: "session", scopeId, runId, organization, material: item });
    const activity = activityJournal ? createActivityRecorder(activityJournal, runId) : undefined;
    const run = await Run.create<Input | undefined, Output, Request, Response>(runId, input, {
      journal: journalFor,
      execute: organize(material, { append, runId, ...(activity ? { activity } : {}) }),
      ...(parent === undefined ? {} : { parent }),
      organization,
      scope: scopeId,
    });
    live.set(runId, run);
    return run;
  };

  const launch = async (
    input: Input | undefined,
    scopeId: string,
    material: readonly Material[],
    parent?: string,
  ): Promise<HarnessRun<Output>> => {
    const runId = randomUUID();
    const run = await create(runId, input, scopeId, material, parent);
    const done = run.start().then(
      state => finish(runId, scopeId, state),
    ).finally(() => {
      live.delete(runId);
      watchers.delete(runId);
    });
    return { runId, scopeId, done };
  };

  /** 材料是组织方式私有的：换一个实现来接着写同一段材料之前先拦住。 */
  const assertOwnership = (scopeId: string, records: readonly MemoryRecord<Material>[]) => {
    const foreign = records.find(record =>
      record.organization !== undefined && record.organization !== organization);
    if (foreign) {
      throw new Error(
        `Scope ${scopeId} was written by "${foreign.organization}", but this harness uses "${organization}"`,
      );
    }
  };

  /** 作用域归谁：必须是这个 harness 定义、这个组织方式建出来的。 */
  const assertScope = (scope: Scope) => {
    if (scope.harness !== name || scope.organization !== organization) {
      throw new Error(
        `Scope ${scope.id} belongs to "${scope.harness}" / "${scope.organization}", ` +
        `but this harness is "${name}" / "${organization}"`,
      );
    }
  };

  /** 建一个作用域实例。给了 id 就用它，撞了会失败。 */
  const spawn = async (id: string = randomUUID()): Promise<Scope> => {
    const scope: Scope = { id, harness: name, organization, createdAt: Date.now() };
    await scopes.create(scope);
    return scope;
  };

  const open = (id: string) => scopes.get(id);

  const instances = async (): Promise<readonly HarnessInstance[]> => {
    const entries: HarnessInstance[] = [];
    for (const scope of await scopes.list()) {
      const records = await store.read("session", scope.id);
      entries.push({
        ...scope,
        records: records.length,
        runs: new Set(records.map(record => record.runId)).size,
      });
    }
    return entries.sort((left, right) => left.id.localeCompare(right.id));
  };

  /** 复制一段材料到新作用域；归属、组织方式跟着源走，材料原样不动。 */
  const fork = async (scopeId: string): Promise<Scope> => {
    const source = await scopes.get(scopeId);
    if (!source) throw new Error(`Unknown scope: ${scopeId}`);
    const copy: Scope = {
      id: randomUUID(),
      harness: source.harness,
      organization: source.organization,
      createdAt: Date.now(),
    };
    await scopes.create(copy);
    for (const record of await store.read("session", scopeId)) {
      await store.append({
        scope: "session",
        scopeId: copy.id,
        runId: record.runId,
        ...(record.organization === undefined ? {} : { organization: record.organization }),
        material: record.material,
      });
    }
    return copy;
  };

  const runs = async (): Promise<readonly HarnessRunSummary<Input>[]> => {
    const summaries: HarnessRunSummary<Input>[] = [];
    for (const id of await journal.list()) {
      const states = await journal.read(id);
      const last = states[states.length - 1];
      if (!last) continue;
      summaries.push({
        id,
        status: last.status,
        ...(last.input !== undefined ? { input: last.input } : {}),
        ...(last.organization !== undefined ? { organization: last.organization } : {}),
        ...(last.scope !== undefined ? { scope: last.scope } : {}),
      });
    }
    return summaries.sort((left, right) => left.id.localeCompare(right.id));
  };

  /** 在作用域里开一次运行；不给作用域就新建一个实例。不阻塞。 */
  const start = async (
    input: Input,
    options: { scope?: string; parent?: string } = {},
  ): Promise<HarnessRun<Output>> => {
    let scope: Scope;
    if (options.scope === undefined) {
      scope = await spawn();
    } else {
      const found = await open(options.scope);
      if (!found) throw new Error(`Unknown scope: ${options.scope}`);
      assertScope(found);
      scope = found;
    }
    const records = await store.read("session", scope.id);
    assertOwnership(scope.id, records);
    return launch(input, scope.id, records.map(record => record.material), options.parent);
  };

  return {
    spawn,
    open,
    instances,
    fork,
    start,

    /** 开始一次运行，等它到终态。 */
    async run(input: Input, options: { scope?: string; parent?: string } = {}): Promise<HarnessResult<Output>> {
      return (await start(input, options)).done;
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
      // 材料是组织方式私有的：换了实现就不该拿旧材料接着跑。
      if (last.organization !== undefined && last.organization !== organization) {
        throw new Error(
          `Run ${runId} was organized by "${last.organization}", but this harness uses "${organization}"`,
        );
      }
      if (last.scope !== undefined) {
        const scope = await open(last.scope);
        if (!scope) throw new Error(`Run ${runId} lives in unknown scope: ${last.scope}`);
        assertScope(scope);
        const records = await store.read("session", scope.id);
        assertOwnership(scope.id, records);
        return (await launch(undefined, scope.id, records.map(record => record.material))).done;
      }
      // 旧记录没有 scope：退回扫描，找到材料所在的作用域为止。
      for (const scopeId of await store.list("session")) {
        const records = await store.read("session", scopeId);
        if (records.some(record => record.runId === runId)) {
          assertOwnership(scopeId, records);
          return (await launch(undefined, scopeId, records.map(record => record.material))).done;
        }
      }
      // 一条材料都没写过：什么都没发生，按原输入重来。
      return (await launch(last.input, (await spawn()).id, [])).done;
    },

    /** 回答一次等待。运行不在本进程或没有对应等待时返回 false。 */
    async respond(runId: string, requestId: number, response: Response): Promise<boolean> {
      const run = live.get(runId);
      return run ? run.respond(requestId, response) : false;
    },

    /** 请求取消。运行不在本进程时返回 false。 */
    async cancel(runId: string, reason: unknown = new Error("Run cancelled")): Promise<boolean> {
      const run = live.get(runId);
      return run ? run.cancel(reason) : false;
    },

    /** 观察一次运行的每一次状态变化；订阅时已有的状态会先给一次。 */
    watch(runId: string, listener: (state: Snapshot) => void): () => void {
      const set = watchers.get(runId) ?? new Set<(state: Snapshot) => void>();
      watchers.set(runId, set);
      set.add(listener);
      const running = live.get(runId);
      if (running) listener(running.snapshot);
      return () => {
        set.delete(listener);
        if (!set.size) watchers.delete(runId);
      };
    },

    runs,

    /** 一次运行写下的材料。审计在记录上做，执行路径里不做。 */
    async records(runId: string): Promise<readonly MemoryRecord<Material>[]> {
      const last = (await journal.read(runId)).at(-1);
      if (!last) return [];
      if (last.scope !== undefined) {
        const records = await store.read("session", last.scope);
        return records.filter(record => record.runId === runId);
      }
      for (const scopeId of await store.list("session")) {
        const records = await store.read("session", scopeId);
        if (records.some(record => record.runId === runId)) {
          return records.filter(record => record.runId === runId);
        }
      }
      return [];
    },

    /** 读一次运行的状态序列。 */
    show(runId: string): Promise<readonly Snapshot[]> {
      return journal.read(runId);
    },

    /** 一次运行做过的操作。没配活动记录时是空的。 */
    activities(runId: string): Promise<readonly Activity[]> {
      return activityJournal ? activityJournal.read(runId) : Promise.resolve([]);
    },
  };
}
