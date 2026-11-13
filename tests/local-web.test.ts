import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { createLocalServer } from "../scripts/local-server";

test("local server serves the built client without exposing paths", async () => {
  await mkdir(".local/tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".local/tmp/web-"));
  await mkdir(resolve(directory, "assets"));
  await writeFile(resolve(directory, "index.html"), "<!doctype html><title>Harness</title>");
  await writeFile(resolve(directory, "assets", "app.js"), "console.log('app')");
  const server = createLocalServer({ cwd: directory, model: "fixture", directory });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const page = await fetch(origin + "/");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    assert.match(await page.text(), /Harness/);

    const script = await fetch(origin + "/assets/app.js");
    assert.equal(script.status, 200);
    assert.match(script.headers.get("content-type") ?? "", /javascript/);
    assert.match(script.headers.get("cache-control") ?? "", /immutable/);

    assert.equal((await fetch(origin + "/missing.js")).status, 404);
    assert.equal((await fetch(origin + "/api/harness/nope")).status, 404);
    assert.equal((await fetch(origin + "/", { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
    const head = await fetch(origin + "/", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
  } finally {
    server.close();
    server.closeAllConnections();
    assert(directory.startsWith(resolve(".local/tmp") + sep));
    await rm(directory, { recursive: true, force: true });
  }
});
