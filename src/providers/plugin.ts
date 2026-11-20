/**
 * 供应商这项能力本身：按名字开模型。
 *
 * 有哪些来源由装配的人给；能力只负责"有这个入口"。
 */
import type { Plugin } from "../harness/assembly";
import type { Model } from "./contract";
import { createModelProviders, type ModelProvider } from "./model-providers";

export type { Model, ModelItem, ModelReply, ModelRequest } from "./contract";

/** 供应商能力的入口：按来源和模型名开模型。 */
export type Models = ReturnType<typeof createModelProviders<Model>>;

/** 挂上之后，`models` 这个名字就能按来源和模型名开出模型。 */
export function modelsCapability(providers: readonly ModelProvider<Model>[]): Plugin {
  return {
    install(host) {
      host.provide("models", createModelProviders(providers));
    },
  };
}
