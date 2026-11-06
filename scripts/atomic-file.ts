import { open, rename, link, unlink } from "node:fs/promises";
import { dirname, basename, resolve } from "node:path";
import { randomUUID } from "node:crypto";

/** Same-directory publication: data is synced before the destination becomes visible. */
export async function atomicFileWrite(
  file: string,
  text: string,
  options: { mode?: number; createOnly?: boolean; signal?: AbortSignal; beforePublish?: () => Promise<void> } = {},
) {
  options.signal?.throwIfAborted();
  const directory = dirname(file),
    temporary = resolve(directory, `.${basename(file)}.${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", options.mode ?? 0o600);
  try {
    try {
      await handle.writeFile(text, "utf8");
      if (process.platform !== "win32" && options.mode !== undefined && !options.createOnly)
        await handle.chmod(options.mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await options.beforePublish?.();
    options.signal?.throwIfAborted();
    if (options.createOnly) await link(temporary, file);
    else await rename(temporary, file);
    if (process.platform !== "win32") {
      const folder = await open(directory, "r");
      try {
        await folder.sync();
      } finally {
        await folder.close();
      }
    }
  } finally {
    try {
      await unlink(temporary);
    } catch (error: any) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}
