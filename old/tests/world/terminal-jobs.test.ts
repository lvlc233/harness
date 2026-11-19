import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TerminalJobs } from "../../src/world/terminal/jobs";
import { NativeRuntime } from "../../src/kernel/loop";
import { jobTools } from "../../src/kernel/jobs";

test("terminal jobs execute real commands, persist results and never replay on reload", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-jobs-"));
  const jobs = new TerminalJobs(directory, process.cwd()); await jobs.initialize();
  const job = await jobs.start("echo HARNESS_JOB_OK");
  const result = await jobs.wait(job.id);
  assert.equal(result.status, "completed"); assert(result.output.includes("HARNESS_JOB_OK"));
  const archive = await TerminalJobs.inspect(directory, job.id);
  assert.equal((archive as { status: string }).status, "completed");
  await jobs.close();
  const restored = new TerminalJobs(directory, process.cwd()); await restored.initialize();
  assert.deepEqual(restored.get(job.id), result);
  await restored.close();
});

test("model loop approves a job once and receives its actual completed output", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-job-loop-"));
  const jobs = new TerminalJobs(directory, directory); await jobs.initialize();
  let step = 0, approvals = 0;
  const runtime = new NativeRuntime({ maxSteps: 3, tools: jobTools(jobs), async generate(messages) {
    if (++step === 1) return { role: "assistant", content: null, tool_calls: [{ id: "start", type: "function", function: { name: "start_job", arguments: JSON.stringify({ command: "echo REAL_JOB_LOOP_OUTPUT" }) } }] };
    if (step === 2) {
      const job = JSON.parse(messages.at(-1)!.content!);
      assert.equal(typeof job.id, "string");
      return { role: "assistant", content: null, tool_calls: [{ id: "wait", type: "function", function: { name: "wait_job", arguments: JSON.stringify({ id: job.id }) } }] };
    }
    const result = JSON.parse(messages.at(-1)!.content!);
    assert.equal(result.status, "completed"); assert(result.output.includes("REAL_JOB_LOOP_OUTPUT"));
    return { role: "assistant", content: "verified" };
  } });
  try {
    await runtime.run("job", event => {
      if (event.type === "request" && event.request.kind === "approval") { approvals++; void runtime.respond(event.request.id, { decision: "allow-once" }); }
    }, new AbortController().signal);
    assert.equal(approvals, 1); assert.equal(jobs.list().length, 1);
  } finally { await jobs.close(); }
});

test("job start refuses to return a successful handle when intent cannot be persisted", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-job-failure-"));
  const blocked = join(directory, "not-a-directory"); await writeFile(blocked, "blocked");
  const jobs = new TerminalJobs(blocked, directory);
  await assert.rejects(jobs.start("echo MUST_NOT_RUN"));
  assert.throws(() => jobs.list());
  await jobs.close().catch(() => {});
});

test("cancelling a wait returns promptly while owner close interrupts the real job", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-job-cancel-"));
  const jobs = new TerminalJobs(directory, directory); await jobs.initialize();
  const job = await jobs.start('node -e "setTimeout(()=>{},10000)"');
  try { await assert.rejects(jobs.wait(job.id, AbortSignal.timeout(10))); }
  finally { await jobs.close(); }
  const stopped = jobs.get(job.id);
  if (stopped.status === "unknown") {
    assert.match(stopped.output, /may still be running/);
    assert.equal(stopped.finishedAt, undefined);
  } else assert.equal(stopped.status, "interrupted");
});

test("loading an unfinished job preserves unknown execution state without replay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-job-restore-"));
  const id = "12345678-1234-1234-1234-123456789abc";
  await writeFile(join(directory, id + ".json"), JSON.stringify({ schemaVersion: 1, job: {
    id, command: "MUST_NOT_RUN", status: "running", output: "old output", createdAt: 1,
  } }));
  assert.equal((await TerminalJobs.inspect(directory, id) as { status: string }).status, "running");
  const jobs = new TerminalJobs(directory, directory); await jobs.initialize();
  assert.equal(jobs.get(id).status, "unknown");
  assert.equal(jobs.get(id).finishedAt, undefined);
  assert.match(jobs.get(id).statusDetail!, /may still be running/);
  assert.equal(jobs.get(id).output, "old output");
  await jobs.close();
  assert.equal((await TerminalJobs.inspect(directory, id) as { status: string }).status, "unknown");
});

test("running jobs expose collected output before process completion", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-job-live-"));
  const jobs = new TerminalJobs(directory, directory); await jobs.initialize();
  const job = await jobs.start('node -e "process.stdout.write(\'LIVE_JOB_OUTPUT\');setTimeout(()=>{},10000)"');
  try {
    for (let attempt = 0; attempt < 100 && !jobs.get(job.id).output.includes("LIVE_JOB_OUTPUT"); attempt++)
      await new Promise(accept => setTimeout(accept, 20));
    assert(jobs.get(job.id).output.includes("LIVE_JOB_OUTPUT"));
    assert.equal(jobs.get(job.id).status, "running");
  } finally { await jobs.close(); }
});

test("job quotas reject extra admissions without launching another command", async () => {
  const directory = await mkdtemp(join(tmpdir(), "harness-job-quota-"));
  const jobs = new TerminalJobs(directory, directory, { maxConcurrent: 1, maxJobs: 1 }); await jobs.initialize();
  const job = await jobs.start("echo FIRST_JOB"); await jobs.wait(job.id);
  await assert.rejects(jobs.start("echo MUST_NOT_RUN"), /limit/i);
  assert.equal(jobs.list().length, 1); await jobs.close();
});
