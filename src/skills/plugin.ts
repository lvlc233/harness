/**
 * skill 这项能力本身：一个注册表。
 */
import type { Plugin } from "../harness/assembly";
import { createSkillRegistry, type SkillRegistry } from "./skill";

export type { Skill, SkillEntry, SkillRegistry, SkillSummary } from "./skill";

/** 挂上之后，`skills` 这个名字就能列和取。 */
export const skillsCapability: Plugin = {
  install(host) {
    const skills: SkillRegistry = createSkillRegistry();
    host.provide("skills", skills);
  },
};
