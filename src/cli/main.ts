/**
 * 入口：按环境变量装一套东西，在会话里走一轮。
 *
 * 它不做判断，只是把已经有零件接起来——验证用的入口，不是产品界面。
 */
import { agentMode, type Agent } from "../agent/mode";
import { answerMode } from "../agent/answer";
import { createAssembly, type Row } from "../harness/assembly";
import type { Model } from "../providers/contract";
import type { ModelProvider } from "../providers/model-providers";
import { modelsCapability } from "../providers/plugin";
import { createAnthropicModel, createOpenAIChatModel, createOpenAIModel } from "../providers/targets";
import { localSandbox } from "../sandbox/plugin";
import { skillsFromDirectory } from "../skills/directory";
import { skillsCapability } from "../skills/plugin";
import { skillTools } from "../skills/tools";
import { createFileBackend } from "../storage/file-backend";
import { storageCapability, type Storage } from "../storage/plugin";
import type { Session } from "../storage/session";
import { fileTools } from "../tools/files";
import { toolsCapability } from "../tools/registry";
import { readConfig, type RunConfig } from "./config";

function modelSource(config: RunConfig): ModelProvider<Model> {
  return {
    id: config.provider,
    open: (name: string): Model => {
      const options = {
        apiKey: config.apiKey,
        stream: true,
        ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
        ...(config.verbose
          ? {
              observeGeneration: (source: { protocol: string; requestedModel: string; reportedModel?: string }) => {
                console.error(`[模型] ${source.protocol} / ${source.reportedModel ?? source.requestedModel}`);
              },
            }
          : {}),
      };
      switch (config.provider) {
        case "openai-responses":
          return createOpenAIModel({ ...options, model: name });
        case "openai-chat":
          return createOpenAIChatModel({ ...options, model: name });
        case "anthropic":
          return createAnthropicModel({ ...options, model: name });
      }
    },
  };
}

function rowsFor(config: RunConfig): Row[] {
  // Anthropic 每次请求都要输出上限，没给就按一个保守值。
  const maxOutputTokens = config.maxOutputTokens ?? (config.provider === "anthropic" ? 4096 : undefined);
  return [
    { id: "tools", plugin: toolsCapability },
    { id: "sandbox", plugin: localSandbox(config.workspace) },
    { id: "files", plugin: fileTools },
    { id: "skills", plugin: skillsCapability },
    ...(config.skillsDir === undefined
      ? []
      : [
          { id: "skill-source", plugin: skillsFromDirectory(config.skillsDir) },
          { id: "skill-tools", plugin: skillTools },
        ]),
    { id: "storage", plugin: storageCapability(createFileBackend(config.dataDir)) },
    { id: "models", plugin: modelsCapability([modelSource(config)]) },
    {
      id: "mode",
      plugin: config.mode === "agent"
        ? agentMode({
            name: "agent",
            provider: config.provider,
            model: config.model,
            ...(config.instructions === undefined ? {} : { instructions: config.instructions }),
            ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
          })
        : answerMode({
            name: "answer",
            provider: config.provider,
            model: config.model,
            ...(config.instructions === undefined ? {} : { instructions: config.instructions }),
            ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
          }),
    },
  ];
}

async function openSession(storage: Storage, config: RunConfig): Promise<Session> {
  if (config.session !== undefined) {
    const found = await storage.open(config.session);
    if (!found) throw new Error(`没有这个会话：${config.session}`);
    return found;
  }
  return storage.create(config.workspace);
}

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let config: RunConfig;
  try {
    config = readConfig(env, argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }

  const assembly = createAssembly();
  try {
    await assembly.load(rowsFor(config));

    const storage = assembly.get<Storage>("storage");
    const agent = assembly.get<Agent>("agent");
    if (!storage) throw new Error("存储能力没有交出来");
    if (!agent) throw new Error("模式没有交出一轮");

    const session = await openSession(storage, config);
    const controller = new AbortController();
    process.once("SIGINT", () => controller.abort(new Error("被按下 Ctrl+C")));

    let streamed = 0;
    const result = await agent.turn(session, config.input, controller.signal, {
      onText: delta => {
        streamed += delta.length;
        process.stdout.write(delta);
      },
    });

    if (streamed > 0) process.stdout.write("\n");
    if (result.type === "final" && streamed === 0) console.log(result.text);
    if (result.type === "error") console.error(`[出错] ${result.message}`);
    if (result.type === "cancelled") console.error("[打断] 这一轮停下了");

    const events = await session.events();
    const usage = events.reduce((total, event) => total + (event.kind === "usage" ? event.usage.totalTokens : 0), 0);
    console.error(`[会话] ${session.id}`);
    console.error(`[日志] ${config.dataDir}`);
    console.error(`[用量] ${usage}`);

    return result.type === "final" ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    await assembly.dispose();
  }
}
