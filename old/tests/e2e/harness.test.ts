import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  writeFile,
  readFile,
  rm,
  symlink,
  rename,
  unlink,
} from "node:fs/promises";
import { resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { HarnessRuns } from "../../src/run/runs";
import { HarnessProjects } from "../../src/world/projects";
import type { HostEvent } from "../../src/contract/protocol";
import type { HarnessRun } from "../../src/contract/harness";
import { runTerminal } from "../../src/world/terminal/terminal.mjs";

async function fixture() {
  await mkdir(".local/tmp", { recursive: true });
  const path = await mkdtemp(resolve(".local/tmp/harness-"));
  return {
    path,
    async dispose() {
      assert(path.startsWith(resolve(".local/tmp") + sep));
      await rm(path, { recursive: true, force: true });
    },
  };
}
const wait = async (predicate: () => boolean) => {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("State did not settle");
};
test("run queue survives detached readers, isolates approvals and cancellation, and persists terminal records", async () => {
  const f = await fixture();
  const controls = new Map<
    string,
    { emit: (e: HostEvent) => void; finish: () => void }
  >();
  let started = 0;
  const manager = new HarnessRuns(
    resolve(f.path, "runs"),
    {
      executable: "fixture",
      args: [],
      cwd: f.path,
      env: {},
      provider: "fixture",
      model: "fixture",
      harness: true,
    },
    () => ({
      async run(prompt, emit, signal) {
        started++;
        emit({ type: "text", text: `started:${prompt}` });
        await new Promise<void>((accept, reject) => {
          controls.set(prompt, { emit, finish: accept });
          signal.addEventListener("abort", () => reject(new Error("stopped")), {
            once: true,
          });
        });
        emit({ type: "done" });
      },
      async stop() {},
      async respond(_id, response) {
        if (response.decision !== "allow-once") throw new Error("bad response");
      },
    }),
  );
  try {
    await manager.initialize();
    const make = (box: string) =>
      manager.create({
        workspaceId: "w",
        boxId: box,
        prompt: box,
        cwd: f.path,
        permission: "ask",
      });
    const first = await make("first"),
      second = await make("second");
    await make("third");
    const queued = await make("fourth");
    await wait(() => started === 3);
    assert.equal(manager.get(queued.id).status, "queued");
    await assert.rejects(make("first"));
    const unsubscribe = manager.subscribe(first.id, () => {});
    unsubscribe();
    assert.equal(manager.get(first.id).status, "running");
    controls.get("first")!.emit({
      type: "request",
      request: {
        id: "approval-first",
        kind: "approval",
        title: "write fixture",
        description: "controlled fixture",
        status: "pending",
      },
    });
    await wait(() => manager.get(first.id).status === "waiting");
    await assert.rejects(
      manager.respond(second.id, "approval-first", { decision: "allow-once" }),
    );
    await manager.respond(first.id, "approval-first", {
      decision: "allow-once",
    });
    assert.equal(manager.requests(first.id).length, 0);
    await manager.cancel(second.id);
    await wait(() => manager.get(second.id).status === "stopped");
    await wait(() => started === 4);
    assert.equal(manager.get(first.id).status, "running");
    controls.get("first")!.finish();
    await wait(() => manager.get(first.id).status === "completed");
    await manager.close();
    const saved = JSON.parse(
      await readFile(resolve(f.path, "runs", first.id + ".json"), "utf8"),
    ) as HarnessRun;
    assert.equal(saved.status, "completed");
    assert.equal(saved.events.at(-1)?.event.type, "done");
    assert(saved.events.some((r) => r.event.type === "text"));
    await assert.rejects(
      manager.respond(first.id, "approval-first", { decision: "allow-once" }),
    );
  } finally {
    await manager.close();
    await f.dispose();
  }
});
test("an approval acknowledgement cannot revive a task that finishes concurrently", async () => {
  const f = await fixture();
  let finish: () => void = () => {};
  const manager = new HarnessRuns(
    resolve(f.path, "runs"),
    {
      executable: "fixture",
      args: [],
      cwd: f.path,
      env: {},
      provider: "fixture",
      model: "m",
    },
    () => ({
      async run(_prompt, emit, signal) {
        await new Promise<void>((resolve, reject) => {
          finish = resolve;
          signal.addEventListener("abort", () => reject(new Error("stop")), {
            once: true,
          });
          emit({
            type: "request",
            request: {
              id: "approve",
              kind: "approval",
              title: "test",
              description: "fixture",
              status: "pending",
            },
          });
        });
      },
      async stop() {},
      async respond() {
        const saved = JSON.parse(
          await readFile(
            resolve(f.path, "runs", manager.list()[0].id + ".json"),
            "utf8",
          ),
        ) as HarnessRun;
        assert(
          saved.events.some(
            (row) =>
              row.event.type === "request" &&
              row.event.request.status === "resolved",
          ),
        );
        finish();
      },
    }),
  );
  try {
    await manager.initialize();
    const run = await manager.create({
      workspaceId: "w",
      boxId: "b",
      prompt: "fixture",
      cwd: f.path,
      permission: "ask",
    });
    await wait(() => manager.get(run.id).status === "waiting");
    await manager.respond(run.id, "approve", { decision: "allow-once" });
    await wait(() => manager.get(run.id).status === "completed");
    assert.equal(manager.get(run.id).status, "completed");
  } finally {
    await manager.close();
    await f.dispose();
  }
});

test("cancelling during pending request expiry preserves the sole terminal event", async () => {
  const f = await fixture();
  const directory = resolve(f.path, "runs");
  let finish!: () => void;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  const manager = new HarnessRuns(directory, {
    executable: "fixture", args: [], cwd: f.path, env: {}, provider: "fixture", model: "m",
  }, () => ({
    async run(_prompt, emit) {
      emit({ type: "request", request: {
        id: "approve", kind: "approval", title: "test", description: "fixture", status: "pending",
      } });
      await finished;
    },
    async stop() { finish(); },
    async respond() {},
  }));
  try {
    await manager.initialize();
    const run = await manager.create({ workspaceId: "w", boxId: "b", prompt: "fixture", cwd: f.path, permission: "ask" });
    let cancellation: Promise<void> | undefined;
    manager.subscribe(run.id, ({ event }) => {
      if (event.type === "request" && event.request.status === "expired")
        cancellation = manager.cancel(run.id);
    });
    await wait(() => manager.get(run.id).status === "waiting");
    finish();
    await wait(() => cancellation !== undefined);
    await cancellation;
    await manager.close();
    const saved = JSON.parse(await readFile(resolve(directory, run.id + ".json"), "utf8")) as HarnessRun;
    assert.equal(saved.status, "completed");
    assert.equal(saved.events.at(-1)?.event.type, "done");
    assert.equal(saved.events.filter(({ event }) => event.type === "done").length, 1);
    assert(!saved.events.some(({ event }) => event.type === "error" && event.message === "已取消排队。"));
  } finally {
    finish();
    await manager.close();
    await f.dispose();
  }
});

test("queued cancellation cannot be started by a concurrent drain", async () => {
  const f = await fixture();
  const finish: Array<() => void> = [];
  const started: string[] = [];
  const manager = new HarnessRuns(
    resolve(f.path, "runs"),
    {
      executable: "fixture",
      args: [],
      cwd: f.path,
      env: {},
      provider: "fixture",
      model: "m",
    },
    () => ({
      async run(prompt, _emit, signal) {
        started.push(prompt);
        await new Promise<void>((accept, reject) => {
          finish.push(accept);
          signal.addEventListener("abort", () => reject(new Error("stop")), {
            once: true,
          });
        });
      },
      async stop() {},
      async respond() {},
    }),
  );
  try {
    await manager.initialize();
    for (let i = 0; i < 3; i++)
      await manager.create({
        workspaceId: "w",
        boxId: String(i),
        prompt: String(i),
        cwd: f.path,
        permission: "ask",
      });
    const queued = await manager.create({
      workspaceId: "w",
      boxId: "queued",
      prompt: "queued",
      cwd: f.path,
      permission: "ask",
    });
    await wait(() => started.length === 3);
    const cancellation = manager.cancel(queued.id);
    const repeatedCancellation = manager.cancel(queued.id);
    finish[0]();
    await Promise.all([cancellation, repeatedCancellation]);
    await wait(() => manager.list().some((r) => r.status === "completed"));
    assert(!started.includes("queued"));
    assert.equal(manager.get(queued.id).status, "stopped");
    assert.equal(
      manager.get(queued.id).events.filter((row) => row.event.type === "done")
        .length,
      1,
    );
  } finally {
    await manager.close();
    await f.dispose();
  }
});

test("failure of the final save reports failed with exactly one final done", async () => {
  const f = await fixture(),
    dir = resolve(f.path, "runs"),
    held = resolve(f.path, "held");
  let finish: () => void = () => {},
    started = false,
    moved = false;
  const manager = new HarnessRuns(
    dir,
    {
      executable: "fixture",
      args: [],
      cwd: f.path,
      env: {},
      provider: "fixture",
      model: "m",
    },
    () => ({
      async run() {
        await new Promise<void>((r) => {
          finish = r;
          started = true;
        });
      },
      async respond() {},
      async stop() {
        await rename(dir, held);
        moved = true;
        await writeFile(dir, "block");
      },
    }),
  );
  try {
    await manager.initialize();
    const run = await manager.create({
      workspaceId: "w",
      boxId: "b",
      cwd: f.path,
      prompt: "fixture",
      permission: "ask",
    });
    await wait(() => started);
    finish();
    await wait(() => manager.get(run.id).status === "failed");
    assert.equal(manager.status().storageHealthy, false);
    assert.equal(manager.status().accepting, false);
    await manager.close();
    const events = manager.get(run.id).events;
    assert.equal(events.filter((r) => r.event.type === "done").length, 1);
    assert.equal(events.at(-1)?.event.type, "done");
    assert.equal(events.at(-2)?.event.type, "error");
  } finally {
    finish();
    await manager.close();
    if (moved) {
      await unlink(dir);
      await rename(held, dir);
    }
    await f.dispose();
  }
});

test("restart marks unfinished execution interrupted and does not silently replay mutations", async () => {
  const f = await fixture();
  try {
    const dir = resolve(f.path, "runs");
    await mkdir(dir);
    const id = randomUUID();
    const record: HarnessRun = {
      id,
      workspaceId: "w",
      boxId: "b",
      cwd: f.path,
      model: "m",
      permission: "ask",
      prompt: "write something",
      status: "running",
      createdAt: 1,
      updatedAt: 1,
      events: [
        {
          seq: 1,
          time: 1,
          event: {
            type: "request",
            request: {
              id: "stale-approval",
              kind: "approval",
              title: "old",
              description: "old",
              status: "pending",
            },
          },
        },
      ],
    };
    await writeFile(resolve(dir, id + ".json"), JSON.stringify(record));
    const queuedId = randomUUID();
    await writeFile(
      resolve(dir, queuedId + ".json"),
      JSON.stringify({
        ...record,
        id: queuedId,
        boxId: "queued",
        status: "queued",
      }),
    );
    let executed = false;
    const manager = new HarnessRuns(
      dir,
      {
        executable: "unused",
        args: [],
        cwd: f.path,
        env: {},
        provider: "fixture",
        model: "m",
      },
      () => {
        executed = true;
        throw new Error("must not replay");
      },
    );
    await manager.initialize();
    assert.equal(manager.get(id).status, "interrupted");
    assert.equal(manager.get(queuedId).status, "interrupted");
    assert.equal(manager.requests(id).length, 0);
    assert.equal(manager.get(id).events.at(-1)?.event.type, "done");
    assert.equal(executed, false);
    await manager.close();
  } finally {
    await f.dispose();
  }
});
test("project binding is durable and text browsing cannot traverse or follow a link outside its root", async () => {
  const f = await fixture();
  try {
    const root = resolve(f.path, "project"),
      outside = resolve(f.path, "outside");
    await mkdir(root);
    await mkdir(outside);
    await writeFile(resolve(root, "readme.md"), "project marker");
    await writeFile(resolve(outside, "secret.txt"), "outside marker");
    const projects = new HarnessProjects(
      resolve(f.path, "projects.json"),
      root,
    );
    await projects.initialize();
    await projects.bind("w", root);
    assert(
      (await projects.fileText("w", "readme.md")).text.includes(
        "project marker",
      ),
    );
    await assert.rejects(projects.fileText("w", "../outside/secret.txt"));
    try {
      await symlink(
        outside,
        resolve(root, "linked"),
        process.platform === "win32" ? "junction" : "dir",
      );
      await assert.rejects(projects.fileText("w", "linked/secret.txt"));
    } catch (e: any) {
      if (!["EPERM", "EACCES"].includes(e.code)) throw e;
    }
    assert(
      (await projects.search("w", "project marker")).some((m) =>
        m.path.includes("readme.md"),
      ),
    );
    const restored = new HarnessProjects(
      resolve(f.path, "projects.json"),
      outside,
    );
    await restored.initialize();
    assert.equal(await restored.root("w"), await projects.root("w"));
  } finally {
    await f.dispose();
  }
});

test("approved terminal executor returns real output, removes provider secrets and enforces a bounded lifetime", async () => {
  const f = await fixture(),
    previous = process.env.OPENCODE_API_KEY;
  process.env.OPENCODE_API_KEY = "HARNESS_TEST_SECRET_DO_NOT_INHERIT";
  try {
    const command =
      process.platform === "win32"
        ? "echo HARNESS_CMD_OK & echo %OPENCODE_API_KEY%"
        : "printf 'HARNESS_CMD_OK %s' \"$OPENCODE_API_KEY\"";
    const result = await runTerminal(command, { cwd: f.path });
    assert.equal(result.exitCode, 0);
    assert(result.output.includes("HARNESS_CMD_OK"));
    assert(!result.output.includes("HARNESS_TEST_SECRET_DO_NOT_INHERIT"));
    await assert.rejects(
      runTerminal(
        process.platform === "win32" ? "ping -n 6 127.0.0.1 >nul" : "sleep 5",
        { cwd: f.path, timeout: 1000 },
      ),
      /stopped|timed out/,
    );
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_API_KEY;
    else process.env.OPENCODE_API_KEY = previous;
    await f.dispose();
  }
});

test("terminal status is not observable before process cleanup and the final done event", async () => {
  const f = await fixture();
  let release: () => void = () => {},
    stopping = false;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const manager = new HarnessRuns(
    resolve(f.path, "runs"),
    {
      executable: "fixture",
      args: [],
      cwd: f.path,
      env: {},
      provider: "fixture",
      model: "m",
    },
    () => ({
      async run() {},
      async respond() {},
      async stop() {
        stopping = true;
        await gate;
      },
    }),
  );
  try {
    await manager.initialize();
    const run = await manager.create({
      workspaceId: "w",
      boxId: "b",
      cwd: f.path,
      prompt: "fixture",
      permission: "ask",
    });
    await wait(() => stopping);
    assert.equal(manager.get(run.id).status, "running");
    release();
    await wait(() => manager.get(run.id).status === "completed");
    assert.equal(manager.get(run.id).events.at(-1)?.event.type, "done");
  } finally {
    release();
    await manager.close();
    await f.dispose();
  }
});

test("record storage failure stops execution and rejects new tasks instead of claiming durable success", async () => {
  const f = await fixture(),
    dir = resolve(f.path, "runs"),
    held = resolve(f.path, "runs-held");
  let emit: ((e: HostEvent) => void) | undefined;
  const manager = new HarnessRuns(
    dir,
    {
      executable: "fixture",
      args: [],
      cwd: f.path,
      env: {},
      provider: "fixture",
      model: "m",
    },
    () => ({
      async run(_p, e, signal) {
        emit = e;
        await new Promise((_r, reject) =>
          signal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          }),
        );
      },
      async respond() {},
      async stop() {},
    }),
  );
  let moved = false;
  try {
    await manager.initialize();
    const run = await manager.create({
      workspaceId: "w",
      boxId: "b",
      cwd: f.path,
      prompt: "fixture",
      permission: "ask",
    });
    await wait(() => !!emit);
    assert(dir.startsWith(f.path + sep) && held.startsWith(f.path + sep));
    await rename(dir, held);
    moved = true;
    await writeFile(dir, "block directory");
    emit!({ type: "text", text: "must not claim saved" });
    await wait(() => manager.get(run.id).status === "failed");
    await manager.close();
    assert(
      manager
        .get(run.id)
        .events.some(
          (r) =>
            r.event.type === "error" && r.event.message.includes("保存失败"),
        ),
    );
    await assert.rejects(
      manager.create({
        workspaceId: "w",
        boxId: "next",
        cwd: f.path,
        prompt: "fixture",
        permission: "ask",
      }),
    );
  } finally {
    await manager.close();
    if (moved) {
      await unlink(dir);
      await rename(held, dir);
    }
    await f.dispose();
  }
});

test("invalid and duplicate approval responses cannot be recorded or delivered", async () => {
  const f = await fixture();
  let delivered = 0;
  let release: () => void = () => {};
  const manager = new HarnessRuns(
    resolve(f.path, "runs"),
    {
      executable: "fixture",
      args: [],
      cwd: f.path,
      env: {},
      provider: "fixture",
      model: "fixture",
    },
    () => ({
      async run(_prompt, emit, signal) {
        emit({
          type: "request",
          request: {
            id: "approval",
            kind: "approval",
            title: "Approve",
            description: "test operation",
            status: "pending",
          },
        });
        await new Promise<void>((accept) =>
          signal.addEventListener("abort", () => accept(), { once: true }),
        );
      },
      async stop() {},
      async respond(_id, response) {
        delivered++;
        if (response.decision)
          await new Promise<void>((accept) => {
            release = accept;
          });
      },
    }),
  );
  try {
    await manager.initialize();
    const run = await manager.create({
      workspaceId: "w",
      boxId: "b",
      cwd: f.path,
      prompt: "test",
      permission: "ask",
    });
    await wait(() => manager.requests(run.id).length === 1);
    await assert.rejects(manager.respond(run.id, "approval", {}));
    assert.equal(manager.requests(run.id).length, 1);
    const first = manager.respond(run.id, "approval", {
      decision: "allow-once",
    });
    const duplicate = manager.respond(run.id, "approval", { decision: "deny" });
    await assert.rejects(duplicate);
    await wait(() => delivered === 1);
    release();
    await first;
    assert.equal(delivered, 1);
  } finally {
    release();
    await manager.close();
    await f.dispose();
  }
});

test("runtime construction failures settle as failed instead of wedging the queue", async () => {
  const f = await fixture();
  const options = {
    executable: "fixture",
    args: [],
    cwd: f.path,
    env: {},
    provider: "fixture",
    model: "fixture",
  };
  const manager = new HarnessRuns(resolve(f.path, "runs"), options, () => {
    throw new Error("constructor failed");
  });
  try {
    await manager.initialize();
    const run = await manager.create({
      workspaceId: "w",
      boxId: "b",
      cwd: f.path,
      prompt: "test",
      permission: "ask",
    });
    await wait(() => manager.get(run.id).status === "failed");
    assert.equal(manager.get(run.id).events.at(-1)?.event.type, "done");
  } finally {
    await manager.close();
    await f.dispose();
  }
});

test("configured concurrency and queue limits constrain admission without starting extra runtimes", async () => {
  const f = await fixture();
  let started = 0;
  const manager = new HarnessRuns(
    resolve(f.path, "runs"),
    {
      cwd: f.path,
      env: {},
      provider: "fixture",
      model: "m",
      maxConcurrentRuns: 1,
      maxQueuedRuns: 1,
    },
    () => ({
      async run(_prompt, _emit, signal) {
        if (signal.aborted) return;
        started++;
        await new Promise<void>((accept) =>
          signal.addEventListener("abort", () => accept(), { once: true }),
        );
      },
      async stop() {},
      async respond() {},
    }),
  );
  try {
    await manager.initialize();
    const create = (boxId: string) =>
      manager.create({
        workspaceId: "w",
        boxId,
        cwd: f.path,
        prompt: "test",
        permission: "ask",
      });
    await create("first");
    const second = await create("second");
    await wait(() => started === 1);
    assert.equal(manager.get(second.id).status, "queued");
    await assert.rejects(create("third"));
    assert.equal(started, 1);
  } finally {
    await manager.close();
    await f.dispose();
  }
});

test("a steering result arriving after done preserves the terminal event and saved instruction status", async () => {
  const f = await fixture();
  const directory = resolve(f.path, "runs");
  let finish = () => {};
  let settle = (_error?: Error) => {};
  let steerStarted = false;
  const manager = new HarnessRuns(directory, {
    executable: "fixture", args: [], cwd: f.path, env: {}, provider: "fixture", model: "m",
  }, () => ({
    async run() { await new Promise<void>(resolve => { finish = resolve; }); },
    async stop() { finish(); },
    async respond() {},
    async steer() {
      await new Promise<void>((resolve, reject) => {
        settle = error => error ? reject(error) : resolve();
        steerStarted = true;
      });
    },
  }));
  try {
    await manager.initialize();
    for (const rejection of [undefined, new Error("Adapter refused steering")]) {
      steerStarted = false;
      const run = await manager.create({ workspaceId: "w", boxId: "b", prompt: "fixture", cwd: f.path, permission: "ask" });
      const done = new Promise<void>(resolve => {
        manager.subscribe(run.id, ({ event }) => { if (event.type === "done") resolve(); });
      });
      const steering = manager.steer(run.id, "follow up");
      const steeringSettled = rejection ? assert.rejects(steering, rejection) : steering;
      await wait(() => steerStarted);
      finish();
      await done;
      settle(rejection);
      await steeringSettled;
      const saved = JSON.parse(await readFile(resolve(directory, run.id + ".json"), "utf8")) as HarnessRun;
      assert.equal(saved.status, "completed");
      assert.equal(saved.events.at(-1)?.event.type, "done");
      assert.equal(saved.events.filter(({ event }) => event.type === "done").length, 1);
      assert.equal(saved.steering?.[0].status, rejection ? "rejected" : "queued");
    }
  } finally {
    finish();
    await manager.close();
    await f.dispose();
  }
});

test("queued user steering survives interruption and is included in explicit continuation", async () => {
  const { NativeRuntime } = await import("../../src/kernel/loop");
  const f = await fixture();
  let count = 0,
    started = false;
  const manager = new HarnessRuns(
    resolve(f.path, "runs"),
    {
      cwd: f.path,
      env: {},
      provider: "native",
      model: "m",
      supportsSteering: true,
    },
    (options, checkpoint) => {
      const first = ++count === 1;
      return new NativeRuntime({
        maxSteps: 1,
        tools: [],
        history: options.history,
        checkpoint,
        async generate(messages, _tools, signal) {
          if (first) {
            started = true;
            signal.throwIfAborted();
            return new Promise((_accept, reject) =>
              signal.addEventListener("abort", () => reject(signal.reason), {
                once: true,
              }),
            );
          }
          assert(
            messages.some(
              (message) => message.content === "retain this steering",
            ),
          );
          assert(!messages.some(message => message.content?.startsWith("withdraw this")));
          return { role: "assistant", content: "continued" };
        },
      });
    },
  );
  try {
    await manager.initialize();
    const run = await manager.create({
      workspaceId: "w",
      boxId: "b",
      cwd: f.path,
      prompt: "start",
      permission: "ask",
    });
    await wait(() => started);
    await manager.steer(run.id, "retain this steering");
    const live = await manager.steer(run.id, "withdraw this while live");
    assert.equal((await manager.withdrawSteering(run.id, live.id)).status, "withdrawn");
    await assert.rejects(manager.withdrawSteering(run.id, live.id), /no longer queued/);
    const archived = await manager.steer(run.id, "withdraw this after stop");
    await manager.cancel(run.id);
    await wait(() => manager.get(run.id).status === "stopped");
    assert.equal((await manager.withdrawSteering(run.id, archived.id)).status, "withdrawn");
    assert.equal(manager.get(run.id).events.at(-1)?.event.type, "done");
    const next = await manager.resume(run.id, "continue");
    await wait(() =>
      ["completed", "failed"].includes(manager.get(next.id).status),
    );
    assert.equal(manager.get(next.id).status, "completed");
  } finally {
    await manager.close();
    await f.dispose();
  }
});
