/**
 * 原子写：先写临时文件并刷盘，再改名覆盖目标。
 *
 * 改名是同目录内的原子操作，所以读者要么看到旧的、要么看到新的，不会看到半个。
 */
import { randomUUID } from "node:crypto";
import { open, rename, mkdir, unlink } from "node:fs/promises";
import { dirname, basename, join } from "node:path";

export async function writeFileAtomic(file: string, text: string): Promise<void> {
  const directory = dirname(file);
  const temporary = join(directory, `.${basename(file)}.${randomUUID()}.tmp`);
  await mkdir(directory, { recursive: true });
  const handle = await open(temporary, "w", 0o600);
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
  // 目录项本身也要刷盘，否则崩溃后可能丢掉刚改的名字。
  if (process.platform !== "win32") {
    const folder = await open(directory, "r");
    try {
      await folder.sync();
    } finally {
      await folder.close();
    }
  }
}
