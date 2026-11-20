/**
 * 一份已配置的供应来源，可按模型标识创建模型目标。
 *
 * 模型是什么类型由调用方决定；这里只做登记与查找。
 */
export type ModelProvider<Model> = Readonly<{
  id: string;
  open(model: string): Model;
}>;

/** 由应用显式注册供应来源。只有选定来源时才创建模型目标。 */
export function createModelProviders<Model>(providers: readonly ModelProvider<Model>[]) {
  const registered = new Map<string, ModelProvider<Model>>();
  for (const provider of providers) {
    if (!provider.id.trim()) throw new Error("Model provider id is required");
    if (registered.has(provider.id)) throw new Error(`Duplicate model provider: ${provider.id}`);
    registered.set(provider.id, provider);
  }

  return {
    open(id: string, model: string): Model {
      const provider = registered.get(id);
      if (!provider) throw new Error(`Unknown model provider: ${id}`);
      if (!model.trim()) throw new Error("Model id is required");
      return provider.open(model);
    },
  };
}
