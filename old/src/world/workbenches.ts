import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { WORKBENCH_DEFINITIONS, type CreateWorkbench, type WorkbenchInstance } from "../contract/workbench";
import { atomicFileWrite } from "../shared/atomic-file";
import { withFileLock } from "../shared/file-locks";

function readDefinitionBinding(value: unknown): CreateWorkbench {
  if (!value || typeof value !== "object") throw new Error("缺少工作台定义。");
  const { definitionId, workspaceId, name } = value as Partial<CreateWorkbench>;
  if (typeof definitionId !== "string" || !Object.hasOwn(WORKBENCH_DEFINITIONS, definitionId))
    throw new Error("工作台定义不存在。");
  if (typeof workspaceId !== "string" || !workspaceId.trim() || workspaceId.length > 256)
    throw new Error("缺少有效的工作区标识。");
  if (typeof name !== "string" || !name.trim() || name.trim().length > 120)
    throw new Error("请输入 1 到 120 个字符的工作台名称。");
  return { definitionId, workspaceId, name: name.trim() };
}

export class HarnessWorkbenches {
  constructor(private readonly file: string) {}

  async list(): Promise<WorkbenchInstance[]> {
    const content = await readFile(this.file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    });
    const rows: unknown = JSON.parse(content);
    if (!Array.isArray(rows)) throw new Error("工作台记录格式错误。");
    return rows.map((row) => {
      const binding = readDefinitionBinding(row);
      if (typeof row.id !== "string" || !row.id) throw new Error("工作台记录缺少标识。");
      return { ...binding, id: row.id };
    });
  }

  async create(input: unknown, hasWorkspace: (id: string) => boolean): Promise<WorkbenchInstance> {
    const binding = readDefinitionBinding(input);
    if (!hasWorkspace(binding.workspaceId)) throw new Error("请先绑定项目目录。");
    const instance = { ...binding, id: randomUUID() };
    await withFileLock(this.file, async () => {
      const instances = await this.list();
      await mkdir(dirname(this.file), { recursive: true });
      await atomicFileWrite(this.file, JSON.stringify([...instances, instance]));
    });
    return instance;
  }
}
