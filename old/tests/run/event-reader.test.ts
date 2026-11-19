import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { readRunEvents } from "../../src/service/events";

test("event reader reconnects with last sequence and suppresses repeated rows", async () => {
  const cursors: string[] = [];
  const server = createServer((req, res) => {
    cursors.push(new URL(req.url!, "http://local").searchParams.get("after")!);
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    const first = JSON.stringify({ seq: 1, time: 1, event: { type: "text", text: "hello" } }) + "\n";
    res.end(first + (cursors.length > 1 ? JSON.stringify({ seq: 2, time: 2, event: { type: "done" } }) + "\n" : ""));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const rows: number[] = [];
  try {
    await readRunEvents(`http://127.0.0.1:${(server.address() as {port:number}).port}/events`, new AbortController().signal, row => rows.push(row.seq));
    assert.deepEqual(rows, [1, 2]); assert.deepEqual(cursors, ["0", "1"]);
  } finally { server.close(); server.closeAllConnections(); }
});
