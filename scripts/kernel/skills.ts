import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { resolve, relative, isAbsolute, sep } from "node:path";
import { parseDocument } from "yaml";
import type { KernelTool } from "./runtime";

type Skill = { name: string; description: string; directory: string };
const boundedText = async (file: string) => {
  if ((await stat(file)).size > 256 * 1024)
    throw new Error("Skill document exceeds 256 KiB");
  return readFile(file, "utf8");
};
export class SkillCatalog {
  private entries = new Map<string, Skill>();
  readonly diagnostics: string[] = [];
  static async discover(roots: string[]) {
    const catalog = new SkillCatalog();
    let scanned = 0;
    const visit = async (directory: string, depth: number) => {
      if (++scanned > 5000)
        throw new Error("Skill scan exceeds directory budget");
      const children = await readdir(directory, { withFileTypes: true });
      if (
        children.some((entry) => entry.name === "SKILL.md" && entry.isFile())
      ) {
        try {
          const source = await boundedText(resolve(directory, "SKILL.md"));
          const header = source
            .replace(/^\uFEFF/, "")
            .match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
          if (!header) throw new Error("Missing YAML frontmatter");
          const document = parseDocument(header[1], { uniqueKeys: true });
          if (document.errors.length)
            throw new Error("Invalid YAML frontmatter");
          const metadata = document.toJS({ maxAliasCount: 20 });
          if (
            !metadata ||
            typeof metadata.name !== "string" ||
            !/^[a-zA-Z0-9._:-]{1,100}$/.test(metadata.name) ||
            typeof metadata.description !== "string" ||
            !metadata.description.trim()
          )
            throw new Error("Invalid skill metadata");
          if (!catalog.entries.has(metadata.name))
            catalog.entries.set(metadata.name, {
              name: metadata.name,
              description: metadata.description,
              directory: await realpath(directory),
            });
          else
            catalog.diagnostics.push(
              `Duplicate skill ignored: ${metadata.name}`,
            );
        } catch (error) {
          catalog.diagnostics.push(`${directory}: ${(error as Error).message}`);
        }
        return;
      }
      if (depth < 5)
        for (const child of children)
          if (
            child.isDirectory() &&
            !child.name.startsWith(".") &&
            child.name !== "node_modules"
          )
            await visit(resolve(directory, child.name), depth + 1);
    };
    for (const root of roots) {
      try {
        await visit(await realpath(root), 0);
      } catch (error: any) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    return catalog;
  }
  list() {
    return [...this.entries.values()].map(({ name, description }) => ({
      name,
      description,
    }));
  }
  async read(name: string, path = "SKILL.md") {
    const entry = this.entries.get(name);
    if (!entry) throw new Error("Unknown skill");
    const target = await realpath(resolve(entry.directory, path)),
      rel = relative(entry.directory, target);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))
      throw new Error("Reference outside skill package");
    return boundedText(target);
  }
  tools(): KernelTool[] {
    return [
      {
        name: "list_skills",
        description:
          "List installed skill names and activation descriptions. Load a matching skill before applying it.",
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        approval: false,
        execute: async () =>
          JSON.stringify({
            skills: this.list(),
            diagnostics: this.diagnostics,
          }),
      },
      {
        name: "read_skill",
        description:
          "Load an installed SKILL.md or one reference within that skill package. References are relative to the skill directory.",
        parameters: {
          type: "object",
          properties: { name: { type: "string" }, path: { type: "string" } },
          required: ["name"],
          additionalProperties: false,
        },
        approval: false,
        execute: async (input) =>
          this.read(
            String(input.name),
            typeof input.path === "string" ? input.path : undefined,
          ),
      },
    ];
  }
}
