import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";
import { createHarnessServer } from "./serve-harness";
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const { dshOptions } = await import("./serve-dsh");
    const { DshRuntime } = await import("./dsh-runtime");
    const options = await dshOptions(true),
      probe = new DshRuntime(options);
    try {
      await probe.initialize();
    } finally {
      await probe.stop();
    }
    const storage = fileURLToPath(
      new URL("../.local/harness/", import.meta.url),
    );
    const { server, runs } = await createHarnessServer(
      options,
      storage,
      (o) =>
        new DshRuntime({
          ...options,
          cwd: o.cwd,
          env: {
            ...o.env,
            DSH_PERMISSION_MODE: {
              ask: "read-only",
              workspace: "workspace-write",
              full: "danger-full-access",
            }[o.permission ?? "ask"],
          },
        }),
    );
    const port = Number(process.env.PORT || 4173);
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    console.log(
      `Harness: http://127.0.0.1:${port}/\nDefault project: ${options.cwd}`,
    );
    const stop = () => {
      void runs.close().finally(() => {
        server.close();
        server.closeAllConnections();
      });
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch {
    console.error("Harness启动失败，请检查DSH安装、配置、运行记录和端口。");
    process.exitCode = 1;
  }
}
