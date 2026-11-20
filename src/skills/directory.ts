/**
 * 从目录里取 skill：每个子目录一份 SKILL.md，开头一段是 YAML 头。
 *
 * 头给名字和描述，正文是剩下的部分。这里只认这个形状，不规定 skill 写什么。
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import type { Plugin } from "../harness/assembly";
import { checkSkillName, type SkillEntry, type SkillRegistry } from "./skill";

type Frontmatter = Readonly<{ meta: Record<string, unknown>; body: string }>;

function splitFrontmatter(text: string, file: string): Frontmatter {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) throw new Error(`skill 文件没有头：${file}`);
  const close = normalized.indexOf("\n---", 4);
  if (close === -1) throw new Error(`skill 文件的头没有收尾：${file}`);
  const after = normalized.slice(close + 4);
  if (after.length > 0 && !after.startsWith("\n")) throw new Error(`skill 文件的头后面不是正文：${file}`);

  let meta: unknown;
  try {
    meta = parse(normalized.slice(4, close));
  } catch (error) {
    throw new Error(`skill 文件的头不是合法 YAML：${file}`, { cause: error });
  }
  if (typeof meta !== "object" || meta === null || Array.isArray(meta))
    throw new Error(`skill 文件的头不是一段映射：${file}`);

  return { meta: meta as Record<string, unknown>, body: after.replace(/^\n/, "") };
}

export async function readSkillDirectory(root: string): Promise<readonly SkillEntry[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(error => {
    throw new Error(`读不到 skill 目录：${root}`, { cause: error });
  });

  const skills: SkillEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = join(root, entry.name, "SKILL.md");
    const text = await readFile(file, "utf8").catch(() => {
      throw new Error(`skill 目录里没有 SKILL.md：${join(root, entry.name)}`);
    });

    const { meta, body } = splitFrontmatter(text, file);
    const declared = typeof meta.name === "string" && meta.name.trim() ? meta.name : entry.name;
    const name = checkSkillName(declared);
    if (typeof meta.description !== "string" || !meta.description.trim())
      throw new Error(`skill 文件没有 description：${file}`);

    skills.push({
      name,
      description: meta.description.trim(),
      body: async () => body.trim(),
    });
  }
  return skills;
}

/** 一个目录里的 skill，作为插件挂进 skill 能力。 */
export function skillsFromDirectory(root: string): Plugin {
  return {
    needs: ["skills"],
    async install(host) {
      const skills = host.get<SkillRegistry>("skills");
      if (!skills) throw new Error("skill 能力还没有挂上");
      for (const entry of await readSkillDirectory(root)) host.effect(skills.add(entry));
    },
  };
}
