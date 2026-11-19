import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import type { ServerResponse } from "node:http";
import { streamRunEvents } from "../../src/service/event-stream";
import type { RunEvent } from "../../src/contract/harness";

test("a blocked event connection resumes from its cursor and drains done before ending", async () => {
  const events: RunEvent[] = Array.from({ length: 100 }, (_, index) => ({
    seq: index + 1, time: index, event: { type: "text", text: String(index) },
  }));
  let terminal = false;
  let wake = () => {};
  let subscriptions = 0;
  class SlowResponse extends EventEmitter {
    destroyed = false;
    ended = false;
    rows: RunEvent[] = [];
    write(line: string) { this.rows.push(JSON.parse(line)); return false; }
    end() { this.ended = true; this.emit("finish"); }
    destroy() { this.destroyed = true; this.emit("close"); }
  }
  const response = new SlowResponse();
  const read = (cursor: number) => ({ events: events.filter(row => row.seq > cursor).slice(0, 8), terminal });
  streamRunEvents(response as unknown as ServerResponse, 20, read, listener => {
    subscriptions++; wake = listener; return () => { subscriptions--; };
  });
  const turn = () => new Promise<void>(done => setImmediate(done));
  await turn();
  assert.equal(response.rows.length, 1);
  events.push({ seq: 101, time: 101, event: { type: "done" } });
  terminal = true;
  for (let index = 0; index < 50; index++) wake();
  await turn();
  assert.equal(response.rows.length, 1, "live events cannot bypass socket backpressure");
  while (response.rows.at(-1)?.seq !== 101) {
    response.emit("drain");
    await turn();
  }
  assert.equal(response.ended, false, "done must drain before closing");
  const finished = once(response, "finish");
  response.emit("drain");
  await finished;
  assert.deepEqual(response.rows.map(row => row.seq), Array.from({ length: 81 }, (_, i) => i + 21));
  assert.equal(subscriptions, 0);
});
