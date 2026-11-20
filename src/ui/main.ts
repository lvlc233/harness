/**
 * 界面这一层的组合根：把能力装起来，让页面能看能发。
 *
 * 模式和界面是两层：页面只认"当前模式"这个名字，换模式就是把模式那一行换掉。
 */
import type { AddressInfo } from "node:net";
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
import { createStorage } from "../storage/session";
import { storageCapability, type Storage } from "../storage/plugin";
import { fileTools } from "../tools/files";
import { toolsCapability } from "../tools/registry";
import { modes as modeNames, readConnection, type Connection, type ModeName } from "../cli/config";
import { createApp, type TurnOutcome } from "./server";

export type StartOptions = Readonly<{
  env?: NodeJS.ProcessEnv;
  port?: number;
  /** 测试用：换掉真的供应商。 */
  providers?: readonly ModelProvider<Model>[];
}>;

export type Started = Readonly<{
  port: number;
  url: string;
  close(): Promise<void>;
}>;

function modelSource(connection: Connection): ModelProvider<Model> {
  return {
    id: connection.provider,
    open: (name: string): Model => {
      const options = {
        apiKey: connection.apiKey,
        stream: true,
        ...(connection.endpoint === undefined ? {} : { endpoint: connection.endpoint }),
      };
      switch (connection.provider) {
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

function rowFor(mode: ModeName, connection: Connection, provider: string, maxOutputTokens: number | undefined): Row {
  return mode === "agent"
    ? {
        id: "mode",
        plugin: agentMode({
          name: "agent",
          provider,
          model: connection.model,
          ...(connection.instructions === undefined ? {} : { instructions: connection.instructions }),
          ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
        }),
      }
    : {
        id: "mode",
        plugin: answerMode({
          name: "answer",
          provider,
          model: connection.model,
          ...(connection.instructions === undefined ? {} : { instructions: connection.instructions }),
          ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
        }),
      };
}

export async function start(options: StartOptions = {}): Promise<Started> {
  const env = options.env ?? process.env;
  const connection = readConnection(env);
  const configured = Boolean(connection.model && connection.apiKey);
  const maxOutputTokens = connection.maxOutputTokens ?? (connection.provider === "anthropic" ? 4096 : undefined);

  const backend = createFileBackend(connection.dataDir);
  const storage: Storage = createStorage(backend);

  const rows = (mode: ModeName): Row[] => [
    { id: "tools", plugin: toolsCapability },
    { id: "sandbox", plugin: localSandbox(connection.workspace) },
    { id: "files", plugin: fileTools },
    { id: "skills", plugin: skillsCapability },
    ...(connection.skillsDir === undefined
      ? []
      : [
          { id: "skill-source", plugin: skillsFromDirectory(connection.skillsDir) },
          { id: "skill-tools", plugin: skillTools },
        ]),
    { id: "storage", plugin: storageCapability(backend) },
    ...(configured
      ? [
          { id: "models", plugin: modelsCapability(options.providers ?? [modelSource(connection)]) },
          rowFor(mode, connection, providerId, maxOutputTokens),
        ]
      : []),
  ];

  const providerId = options.providers?.[0]?.id ?? connection.provider;
  const assembly = createAssembly();
  await assembly.load(rows(connection.mode));

  const server = createApp({
    storage,
    configured,
    modes: modeNames,
    initialMode: connection.mode,
    switchMode: mode => assembly.replace(rows(mode as ModeName)),
    turn: async (sessionId, input, onText): Promise<TurnOutcome> => {
      const agent = assembly.get<Agent>("agent");
      if (!agent) return { type: "error", message: "当前没有模式" };
      const session = await storage.open(sessionId);
      if (!session) return { type: "error", message: "没有这个会话" };

      const result = await agent.turn(session, input, new AbortController().signal, { onText });
      return result.type === "final"
        ? { type: "final", text: result.text }
        : result.type === "cancelled"
          ? { type: "cancelled" }
          : { type: "error", message: result.message };
    },
  });

  const port = options.port ?? Number(env.HARNESS_PORT ?? 8787);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });

  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    url: `http://127.0.0.1:${address.port}`,
    async close() {
      await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
      await assembly.dispose();
    },
  };
}
