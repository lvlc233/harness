/**
 * 命令行入口：跑一次、续一次、列出来、看记录、审计、分叉。
 *
 * 这里只做参数与接线；材料、循环、协议都在下面的层里。
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createJsonlActivities } from "../adapters/activity-jsonl";
import { createJsonlMemory } from "../adapters/memory-jsonl";
import { createJsonlRunJournal } from "../adapters/run-jsonl";
import { createJsonlScopes } from "../adapters/scope-jsonl";
import type { ToolCall } from "../contract/tool";
import { auditConversation } from "../organizations/conversation/audit";
import { createConversationOrganization } from "../organizations/conversation/loop";
import type { ConversationMaterial } from "../organizations/conversation/material";
import type { ConversationModel } from "../organizations/conversation/projection";
import { createAnthropicModel, createOpenAIChatModel, createOpenAIModel } from "../organizations/conversation/protocols/targets";
import { createHarness } from "../service/harness";
import { createReadOnlyHarness } from "../service/readonly";
import { createFileTools } from "../tools/files";
import { createPermissions, PermissionDeniedError } from "../tools/permissions";

type Material = ConversationMaterial<string>;

/** CLI 装一种组织方式；这两个名字会写进作用域和运行记录。 */
const NAME = "cli";
const CONVERSATION = "conversation";

const usage = [
  "harness run <文本> [--conversation <scopeId>] [--dir <目录>] [--approve allow|deny]",
  "harness resume <runId> [--dir <目录>]",
  "harness fork <scopeId> [--dir <目录>]",
  "harness list [--dir <目录>]",
  "harness show <runId> [--dir <目录>]",
  "harness audit <runId> [--dir <目录>]",
  "",
  "环境变量：HARNESS_DIR、HARNESS_PROVIDER、HARNESS_MODEL、HARNESS_API_KEY、HARNESS_ENDPOINT",
].join("\n");

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
}

function model(): ConversationModel {
  const apiKey = process.env.HARNESS_API_KEY?.trim();
  const name = process.env.HARNESS_MODEL?.trim();
  if (!apiKey) throw new Error("HARNESS_API_KEY is required");
  if (!name) throw new Error("HARNESS_MODEL is required");
  const endpoint = process.env.HARNESS_ENDPOINT?.trim();
  const provider = process.env.HARNESS_PROVIDER?.trim() ?? "openai-responses";
  const options = { apiKey, model: name, ...(endpoint ? { endpoint } : {}) };
  if (provider === "openai-responses") return createOpenAIModel(options);
  if (provider === "openai-chat") return createOpenAIChatModel({ ...options, maxCompletionTokens: 4096 });
  if (provider === "anthropic") return createAnthropicModel({ ...options, maxTokens: 4096 });
  throw new Error(`Unknown HARNESS_PROVIDER: ${provider}`);
}

function storage(directory: string) {
  return {
    store: createJsonlMemory<Material>(join(directory, "memory")),
    journal: createJsonlRunJournal<string | undefined, string, null>(join(directory, "runs")),
    activities: createJsonlActivities(join(directory, "activities")),
    scopes: createJsonlScopes(directory),
  };
}

function describe(summary: { id: string; status: string; input?: string; organization?: string; scope?: string }): string {
  const organization = summary.organization ? `  [${summary.organization}]` : "";
  const scope = summary.scope ? `  scope=${summary.scope}` : "";
  return `${summary.id}  ${summary.status}${organization}${scope}${summary.input ? `  ${summary.input}` : ""}`;
}

function describeInstance(instance: {
  id: string; harness: string; organization: string; createdAt: number; records: number; runs: number;
}): string {
  const created = new Date(instance.createdAt).toISOString();
  return `${instance.id}  ${instance.harness}/${instance.organization}  records=${instance.records} runs=${instance.runs}  ${created}`;
}

export async function harnessCli(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  const directory = option(rest, "dir") ?? process.env.HARNESS_DIR ?? ".local/harness";
  const positional = rest.filter((value, index) =>
    !value.startsWith("--") && !(index > 0 && rest[index - 1]?.startsWith("--")));

  try {
    if (command === "run" || command === "resume") {
      const approveFlag = option(rest, "approve") ?? process.env.HARNESS_APPROVE ?? "allow";
      const restricted = ["write_file"];
      const permissions = createPermissions<ToolCall>({
        decide: call => (restricted.includes(call.name) ? "ask" : "allow"),
        approve: async () => approveFlag !== "deny",
      });
      const organization = createConversationOrganization<string>({
        model: model(),
        tools: createFileTools(process.cwd()),
        maxSteps: 8,
        decorateTool: execute => async (call, signal) => {
          try {
            return await permissions.run(call, signal, execute);
          } catch (error) {
            if (error instanceof PermissionDeniedError) return { error: "permission_denied" };
            throw error;
          }
        },
      });
      for (const item of organization.unavailable) console.error(`tool unavailable: ${item.tool.name}: ${item.reason}`);
      const harness = createHarness<Material, string, string>({
        ...storage(directory),
        name: NAME,
        organization: CONVERSATION,
        organize: organization,
      });

      if (command === "run") {
        const input = positional[0] ?? "";
        if (!input.trim()) throw new Error("run needs a message");
        const requested = option(rest, "conversation");
        let scopeId: string | undefined;
        if (requested !== undefined) {
          if (!(await harness.open(requested))) await harness.spawn(requested);
          scopeId = requested;
        }
        const result = await harness.run(input, scopeId === undefined ? {} : { scope: scopeId });
        console.log(JSON.stringify(result, null, 2));
        return result.status === "completed" ? 0 : 1;
      }
      const runId = positional[0];
      if (!runId) throw new Error("resume needs a run id");
      const result = await harness.resume(runId);
      console.log(JSON.stringify(result, null, 2));
      return result.status === "completed" ? 0 : 1;
    }

    const ports = storage(directory);
    const harness = createReadOnlyHarness<Material, string, string>({ ...ports, name: NAME });

    if (command === "list") {
      console.log("runs:");
      for (const run of await harness.runs()) console.log(`  ${describe(run)}`);
      console.log("instances:");
      for (const instance of await harness.instances()) console.log(`  ${describeInstance(instance)}`);
      return 0;
    }

    if (command === "fork") {
      const scopeId = positional[0];
      if (!scopeId) throw new Error("fork needs a scope id");
      const scope = await harness.fork(scopeId);
      console.log(scope.id);
      return 0;
    }

    if (command === "audit") {
      const runId = positional[0];
      if (!runId) throw new Error("audit needs a run id");
      const states = await harness.show(runId);
      if (!states.length) throw new Error(`Unknown run: ${runId}`);
      const organized = states[0]?.organization;
      // 语义审计只认对话材料；别的组织方式的运行宁可拒绝，也不硬套。
      if (organized !== CONVERSATION) {
        throw new Error(
          `Run ${runId} was organized by "${organized ?? "unknown"}"; this audit only reads conversation material`,
        );
      }
      const integrity = await ports.journal.verify(runId);
      const conversation = auditConversation((await harness.records(runId)).map(record => record.material));
      const activities = await harness.activities(runId);
      const byKind: Record<string, number> = {};
      for (const activity of activities) byKind[activity.kind] = (byKind[activity.kind] ?? 0) + 1;
      console.log(JSON.stringify({
        runId,
        integrity,
        conversation,
        activities: {
          total: activities.length,
          byKind,
          failed: activities.filter(activity => activity.outcome === "failed").length,
        },
      }, null, 2));
      return integrity.issues.length === 0 && conversation.consistent ? 0 : 1;
    }

    if (command === "show") {
      const runId = positional[0];
      if (!runId) throw new Error("show needs a run id");
      const states = await harness.show(runId);
      for (const state of states)
        console.log(`#${state.sequence}  ${state.status}${state.status === "waiting" ? `  #${state.request.id}` : ""}`);
      return states.length ? 0 : 1;
    }

    console.log(usage);
    return 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await harnessCli(process.argv.slice(2));
