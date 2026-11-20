/**
 * 装配：把一串插件挂起来、卸下去，或者整串换掉。
 *
 * 这个文件是我们的话和 cordis 之间唯一的接缝。写插件的人不 import cordis，
 * 只用这里给出的 Host；换掉 cordis 时只改这一个文件。
 */
import { Context, type Component, type Fiber } from "cordis";

/** 撤销一件事。 */
export type Disposable = () => unknown;

/** 插件挂上之后拿到的东西。能力还没建起来，所以现在只有这几样。 */
export type Host = Readonly<{
  /** 这一行的配置。 */
  config: unknown;
  /** 注册一个撤销动作；卸载这个插件时执行。 */
  effect(cleanup: Disposable): void;
  /** 交出一件东西，名字就是能力名。卸载时它从这里消失。 */
  provide<T>(name: string, value: T): void;
  /** 取一件已经在那儿的东西；没有就是 undefined。 */
  get<T>(name: string): T | undefined;
}>;

/** 插件：要什么，做什么。 */
export type Plugin = Readonly<{
  /** 挂之前，这些名字必须已经有人交出。 */
  needs?: readonly string[];
  /** 挂上时调用；返回撤销动作，效果等同 host.effect。可以是异步的。 */
  install(host: Host): void | Disposable | Promise<void | Disposable>;
}>;

/** 一行：一个插件和它的配置。 */
export type Row = Readonly<{
  id: string;
  plugin: Plugin;
  config?: unknown;
  disabled?: boolean;
}>;

export type Assembly = Readonly<{
  /** 再挂一层：同一个 id 覆盖已有的那一行，disabled 的行是把它关掉。 */
  load(rows: readonly Row[]): Promise<void>;
  /** 换一串：先挂好新的，成功了才卸掉旧的。挂不起来时旧的那串原样还在。 */
  replace(rows: readonly Row[]): Promise<void>;
  /** 取一件由插件交出的东西。 */
  get<T>(name: string): T | undefined;
  /** 全部卸下。 */
  dispose(): Promise<void>;
}>;

type Mounted = {
  ctx: Context;
  fibers: Map<string, Fiber>;
};

function createMounted(): Mounted {
  return { ctx: new Context(), fibers: new Map() };
}

function componentFor(row: Row): Component {
  return {
    name: row.id,
    ...(row.plugin.needs === undefined ? {} : { inject: [...row.plugin.needs] }),
    apply(context: Context, config: unknown) {
      return row.plugin.install({
        config,
        effect: cleanup => {
          context.effect(() => cleanup);
        },
        provide: (name, value) => {
          context.provide(name, value);
        },
        get: name => context.get(name),
      });
    },
  };
}

function rowsById(rows: readonly Row[]): Map<string, Row> {
  const resolved = new Map<string, Row>();
  for (const row of rows) resolved.set(row.id, row);
  return resolved;
}

async function mount(mounted: Mounted, rows: readonly Row[]): Promise<void> {
  for (const row of rowsById(rows).values()) {
    if (typeof row.plugin?.install !== "function")
      throw new TypeError(`插件行 "${row.id}" 不是一个插件`);

    // 同一个 id 再挂一次，就是替换这一行：先把旧的卸干净。
    const previous = mounted.fibers.get(row.id);
    if (previous) {
      mounted.fibers.delete(row.id);
      await previous.dispose();
    }
    if (row.disabled) continue;

    for (const name of row.plugin.needs ?? []) {
      if (mounted.ctx.get(name) === undefined)
        throw new Error(`插件 "${row.id}" 需要能力 "${name}"，现在还没有`);
    }

    mounted.fibers.set(row.id, await mounted.ctx.use(componentFor(row), row.config));
  }
}

export function createAssembly(): Assembly {
  let current = createMounted();

  return {
    load: rows => mount(current, rows),

    async replace(rows) {
      // 先在新的一副上下文里挂好；挂不起来就把新的扔掉，旧的没动。
      const next = createMounted();
      try {
        await mount(next, rows);
      } catch (error) {
        await next.ctx.fiber.dispose();
        throw error;
      }
      const previous = current;
      current = next;
      await previous.ctx.fiber.dispose();
    },

    get: name => current.ctx.get(name),

    async dispose() {
      const previous = current;
      current = createMounted();
      await previous.ctx.fiber.dispose();
    },
  };
}
