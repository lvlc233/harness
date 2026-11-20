/**
 * skill 这项能力：把"怎么做"的材料交给 agent。
 *
 * 交出来的只有名字、描述和正文；正文按需取，不在这里规定材料从哪来。
 */
export type SkillSummary = Readonly<{
  name: string;
  description: string;
}>;

export type Skill = SkillSummary & Readonly<{ body: string }>;

/** 一条已登记的 skill：摘要先给，正文等有人要再取。 */
export type SkillEntry = SkillSummary & Readonly<{ body(): Promise<string> }>;

export type SkillRegistry = Readonly<{
  add(entry: SkillEntry): () => void;
  /** 所有能用的 skill 的摘要。 */
  list(): readonly SkillSummary[];
  /** 要正文；没有这个 skill 就是 undefined。 */
  read(name: string): Promise<Skill | undefined>;
}>;

const namePattern = /^[a-z0-9][a-z0-9-]*$/;

export function checkSkillName(name: string): string {
  const trimmed = name.trim();
  if (!namePattern.test(trimmed))
    throw new TypeError(`skill 名字只能是小写字母、数字和减号："${name}"`);
  return trimmed;
}

export function createSkillRegistry(): SkillRegistry {
  const entries = new Map<string, SkillEntry>();

  return {
    add(entry) {
      const name = checkSkillName(entry.name);
      if (!entry.description.trim()) throw new TypeError(`skill "${name}" 没有描述`);
      if (entries.has(name)) throw new Error(`skill "${name}" 已经登记过`);
      entries.set(name, { ...entry, name });
      let added = true;
      return () => {
        if (!added) return;
        added = false;
        entries.delete(name);
      };
    },

    list: () => [...entries.values()].map(({ name, description }) => ({ name, description })),

    async read(name) {
      const entry = entries.get(name);
      if (!entry) return undefined;
      return { name: entry.name, description: entry.description, body: await entry.body() };
    },
  };
}
