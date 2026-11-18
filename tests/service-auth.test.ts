import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createLocalServer } from "../scripts/local-server";
import { serviceFetch } from "../scripts/service-fetch";

test("single-owner authentication protects APIs through bearer and browser sign-in", async () => {
  const server = createLocalServer({ cwd: process.cwd(), model: "test", serviceToken: "test-secret" });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const previous = process.env.HARNESS_SERVICE_TOKEN;
  try {
    assert.equal((await fetch(origin + "/api/local-runtime")).status, 401);
    assert.equal((await fetch(origin + "/api/local-runtime", { headers: { authorization: "Bearer wrong" } })).status, 401);
    process.env.HARNESS_SERVICE_TOKEN = "test-secret";
    const response = await serviceFetch(origin + "/api/local-runtime");
    assert.equal(response.status, 200);
    assert(!(await response.text()).includes("test-secret"));
    const login = await fetch(origin + "/auth", { method: "POST", body: "token=test-secret", redirect: "manual" });
    assert.equal(login.status, 303);
    const cookie = login.headers.get("set-cookie");
    assert(cookie);
    assert(cookie.includes("HttpOnly; SameSite=Strict"));
    assert.equal((await fetch(origin + "/api/local-runtime", { headers: { cookie: cookie.split(";")[0] } })).status, 200);
    assert.equal((await fetch(origin + "/api/local-runtime", { headers: { cookie: cookie.split(";")[0], origin: "http://evil.test" } })).status, 403);
  } finally {
    if (previous === undefined) delete process.env.HARNESS_SERVICE_TOKEN;
    else process.env.HARNESS_SERVICE_TOKEN = previous;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
