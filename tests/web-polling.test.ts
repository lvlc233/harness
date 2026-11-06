import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

type Timer = { fn: () => Promise<void>; ms: number; cancelled: boolean };

function loadPoller() {
  const source = readFileSync(new URL("../clients/web/public/polling.js", import.meta.url), "utf8");
  const context: Record<string, unknown> = {};
  runInNewContext(source, context);
  assert.equal(typeof context.createPoller, "function");
  return context.createPoller as (options: Record<string, unknown>) => {
    start: () => Promise<void>;
    retry: () => Promise<void>;
    stop: () => void;
    state: () => { stopped: boolean; failures: number; delay: number };
  };
}

function harness(outcomes: Array<"ok" | "failed" | "skipped">) {
  const timers: Timer[] = [];
  let calls = 0;
  const changes: Array<{ stopped: boolean; failures: number; delay: number }> = [];
  const createPoller = loadPoller();
  const poller = createPoller({
    tick: async () => {
      calls += 1;
      return outcomes[Math.min(calls - 1, outcomes.length - 1)];
    },
    onChange: (state: { stopped: boolean; failures: number; delay: number }) => changes.push(state),
    setTimeout: (fn: () => Promise<void>, ms: number) => {
      const timer = { fn, ms, cancelled: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer: Timer) => {
      timer.cancelled = true;
    },
    baseDelay: 2000,
    maxDelay: 30000,
    maxFailures: 6,
  });
  const next = async () => {
    const timer = timers.at(-1);
    assert.ok(timer, "no scheduled tick");
    assert.equal(timer!.cancelled, false);
    return timer!.fn();
  };
  return { poller, timers, changes, calls: () => calls, next };
}

test("a healthy service is polled at the base interval", async () => {
  const { poller, timers, calls } = harness(["ok"]);
  await poller.start();
  assert.equal(calls(), 1);
  assert.equal(timers.at(-1)?.ms, 2000);
  await timers.at(-1)!.fn();
  assert.equal(calls(), 2);
  assert.equal(poller.state().stopped, false);
  assert.equal(timers.at(-1)?.ms, 2000);
});

test("repeated failures back off and stop the loop instead of retrying forever", async () => {
  const { poller, timers, changes, next, calls } = harness(["failed"]);
  await poller.start();
  assert.equal(timers.at(-1)?.ms, 4000);
  const seen: number[] = [];
  for (let attempt = 2; attempt <= 6; attempt++) {
    seen.push(timers.at(-1)!.ms);
    await next();
  }
  assert.deepEqual(seen, [4000, 8000, 16000, 30000, 30000]);
  assert.equal(poller.state().stopped, true);
  assert.equal(poller.state().failures, 6);
  assert.equal(calls(), 6);
  assert.equal(changes.at(-1)?.stopped, true);
  const armed = timers.length;
  assert.equal(timers.at(-1)!.cancelled, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls(), 6, "a stopped poller must not tick again");
  assert.equal(timers.length, armed, "a stopped poller must not arm another tick");
});

test("a skipped tick keeps the current interval instead of counting as a failure", async () => {
  const { poller, timers, calls } = harness(["skipped"]);
  await poller.start();
  assert.equal(calls(), 1);
  await timers.at(-1)!.fn();
  await timers.at(-1)!.fn();
  assert.equal(calls(), 3);
  assert.equal(poller.state().failures, 0);
  assert.equal(poller.state().stopped, false);
  assert.equal(timers.at(-1)?.ms, 2000);
});

test("manual retry clears the circuit and resumes polling", async () => {
  const { poller, timers, next, calls } = harness(["failed", "failed", "failed", "failed", "failed", "failed", "ok"]);
  await poller.start();
  while (!poller.state().stopped) await next();
  assert.equal(poller.state().stopped, true);
  await poller.retry();
  assert.equal(poller.state().stopped, false);
  assert.equal(poller.state().delay, 2000);
  assert.equal(calls(), 7);
  assert.equal(timers.at(-1)?.ms, 2000);
});

test("a hidden page stops issuing requests but keeps its timer alive", async () => {
  let hidden = true;
  let calls = 0;
  const timers: Timer[] = [];
  const createPoller = loadPoller();
  const poller = createPoller({
    tick: async () => { calls += 1; return "ok"; },
    hidden: () => hidden,
    setTimeout: (fn: () => Promise<void>, ms: number) => {
      const timer = { fn, ms, cancelled: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: () => {},
    baseDelay: 2000,
  });
  await poller.start();
  assert.equal(calls, 0);
  assert.equal(timers.at(-1)?.ms, 2000);
  hidden = false;
  await timers.at(-1)!.fn();
  assert.equal(calls, 1);
});
