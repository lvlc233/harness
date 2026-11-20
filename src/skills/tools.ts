/**
 * 让模型能取 skill 正文的工具。
 *
 * 目录由模式放进指令位；正文按需取，取的时候才过这条工具。
 */
import type { Plugin } from "../harness/assembly";
import { tool } from "../tools/tool";
import type { ToolRegistry } from "../tools/registry";
import type { SkillRegistry } from "./skill";

export const skillTools: Plugin = {
  needs: ["tools", "skills"],
  install(host) {
    const tools = host.get<ToolRegistry>("tools");
    const skills = host.get<SkillRegistry>("skills");
    if (!tools) throw new Error("工具能力还没有挂上");
    if (!skills) throw new Error("skill 能力还没有挂上");

    host.effect(tools.add(tool("read_skill", {
      description: "Read the full text of a skill by its name.",
      input: { name: "string" as const },
      execute: async ({ name }) => {
        const skill = await skills.read(name);
        if (!skill) throw new Error(`没有这个 skill：${name}`);
        return skill.body;
      },
    })));
  },
};
