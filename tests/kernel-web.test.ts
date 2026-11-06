import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { webTools } from "../scripts/kernel/web";

test("web fetch reads real bounded UTF-8 responses and refuses unsafe protocols", async () => {
  const server = createServer((req, res) => { res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }); res.end(req.url === "/large" ? "x".repeat(2 * 1024 * 1024) : "真实网页".repeat(10000)); });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const tool = webTools()[0];
  try {
    assert.equal(tool.approval, true);
    const result = JSON.parse(await tool.execute({ url: `http://127.0.0.1:${(server.address() as {port:number}).port}` }, new AbortController().signal));
    assert.equal(result.status, 200); assert(result.text.startsWith("真实网页"));
    const large = JSON.parse(await tool.execute({ url: `http://127.0.0.1:${(server.address() as {port:number}).port}/large` }, new AbortController().signal));
    assert.equal(large.truncated, true); assert.equal(large.bytes, 1024 * 1024);
    await assert.rejects(tool.execute({ url: "file:///C:/secret" }, new AbortController().signal));
    await assert.rejects(tool.execute({ url: "https://user:password@example.com" }, new AbortController().signal));
  } finally { server.close(); server.closeAllConnections(); }
});
