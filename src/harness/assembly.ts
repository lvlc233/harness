/**
 * 装配：把一串插件挂起来、卸下去。
 *
 * 这个文件是我们的话和 cordis 之间唯一的接缝。写插件的人不 import cordis，
 * 只用这里给出的 Host；换掉 cordis 时只改这一个文件。
 */
import { Context, type Component } from "cordis";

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
  /** 挂上一串插件；同一个 id 出现两次时，后面的那行生效。 */
  load(rows: readonly Row[]): Promise<void>;
  /** 取一件由插件交出的东西。 */
  get<T>(name: string): T | undefined;
  /** 全部卸下。 */
  dispose(): Promise<void>;
}>;

export function createAssembly(): Assembly {
  const ctx = new Context();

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

  return {
    async load(rows) {
      const resolved = new Map<string, Row>();
      for (const row of rows) resolved.set(row.id, row);

      for (const row of resolved.values()) {
        if (row.disabled) continue;
        if (typeof row.plugin?.install !== "function")
          throw new TypeError(`插件行 "${row.id}" 不是一个插件`);

        for (const name of row.plugin.needs ?? []) {
          if (ctx.get(name) === undefined)
            throw new Error(`插件 "${row.id}" 需要能力 "${name}"，现在还没有`);
        }

        await ctx.use(componentFor(row), row.config);
      }
    },
    get: name => ctx.get(name),
    dispose: () => ctx.fiber.dispose(),
  };
}
