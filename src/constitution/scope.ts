/**
 * 作用域：一段材料的归属。
 *
 * 它回答"这段材料是谁的、用哪种组织方式写的、什么时候建的"。
 * 材料本身对它不透明。
 */
export type Scope = Readonly<{
  id: string;
  /** 创建它的 harness 定义。 */
  harness: string;
  /** 写这段材料的组织方式。 */
  organization: string;
  createdAt: number;
}>;

export type ScopeStore = Readonly<{
  create(scope: Scope): Promise<void>;
  get(id: string): Promise<Scope | undefined>;
  list(): Promise<readonly Scope[]>;
}>;
