import { resolve } from "node:path";
import { open, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { harnessVersion } from "../shared/version";
import { exportRun } from "../run/export";
import { readRunEvents } from "../service/events";
import { serviceFetch } from "../service/client";
import type { HarnessRuns } from "../run/runs";
import { auditTranscript } from "../run/audit";
import { terminalText } from "../../clients/terminal/text";
import {
  activeRun,
  isReasoningEffort,
  type HarnessRun,
  type RunEvent,
} from "../contract/harness";

export function cliCommandPrefix(): string {
  return process.argv[1] && resolve(process.argv[1]) === resolve("bin/harness.mjs")
    ? "node bin/harness.mjs"
    : "harness";
}

const commandOptions: Record<string, string[]> = {
  audit: ["url", "format"],
  jobs: ["url", "format", "job-id"],
  children: ["url", "format"],
  checkpoints: ["url", "format"],
  restore: ["url", "format", "checkpoint", "direction", "confirm"],
  "restore-run": ["url", "format", "direction", "confirm", "from"],
  restores: ["url", "format", "receipt"],
  help: [],
  version: ["format"],
  status: ["url", "format"],
  models: ["url", "format"],
  serve: ["cd", "profile"],
  chat: ["url", "workspace", "permission", "resume", "route", "require-terminal-sandbox"],
  project: ["url", "format", "workspace"],
  bind: ["url", "format", "workspace", "path"],
  usage: ["url", "format"],
  title: ["url", "format", "title"],
  output: ["url", "format", "output-id", "offset", "limit"],
  diagnose: ["format", "cd", "profile", "check-terminal-sandbox"],
  "mcp-list": ["format", "cd", "profile"],
  "mcp-inspect": ["format", "cd", "profile"],
  "mcp-serve": ["url", "workspace"],
  run: ["url", "format", "workspace", "box", "permission", "prompt", "mode", "output-schema", "reasoning-effort", "model", "route", "require-terminal-sandbox"],
  list: ["url", "format", "workspace"],
  stats: ["url", "format", "workspace"],
  goals: ["url", "format", "workspace"],
  goal: ["url", "format"],
  "goal-create": ["url", "format", "workspace", "prompt", "max-rounds", "completion-file", "sha256", "max-tokens", "max-cost-usd", "parent", "route", "require-terminal-sandbox"],
  "goal-next": ["url", "format", "revision", "round", "prompt", "automatic"],
  "goal-status": ["url", "format", "revision", "state", "evidence"],
  "goal-budget": ["url", "format", "revision", "max-tokens", "max-cost-usd"],
  compact: ["url", "format"],
  tree: ["url", "format", "workspace"],
  show: ["url", "format"],
  export: ["url", "format", "view"],
  share: ["url", "format"],
  "revoke-share": ["url", "format"],
  import: ["url", "format"],
  search: ["url", "format", "workspace"],
  events: ["url", "format"],
  cancel: ["url", "format"],
  retry: ["url", "format"],
  resume: ["url", "format", "prompt", "workspace", "mode", "model", "preview"],
  fork: ["url", "format", "prompt", "message", "message-id"],
  steer: ["url", "format", "prompt"],
  steering: ["url", "format"],
  "withdraw-steer": ["url", "format", "instruction"],
  respond: ["url", "format", "request", "decision", "answers"],
};
const commands = Object.keys(commandOptions);
const usageLines = `
  audit <run-id>
  jobs <run-id> [--job-id id]
  children <run-id>
  checkpoints <run-id>
  restore <run-id> --checkpoint id [--direction undo|redo] [--confirm preview-token]
  restore-run <run-id> [--from start-run-id] [--direction undo|redo] [--confirm preview-token]
  restores <run-id> [--receipt id]
  chat [--workspace id] [--resume run-id] [--permission ask|workspace|full] [--route name] [--require-terminal-sandbox]
  status [--format json]
  models [--format json]
  stats [--workspace id]
  goals [--workspace id]
  goal <goal-id>
  goal-create --workspace id --prompt <objective> [--require-terminal-sandbox] [--route name] [--parent goal-id] [--max-rounds n] [--max-tokens n] [--max-cost-usd amount] [--completion-file path --sha256 digest]
  goal-next <goal-id> --revision n --round n --prompt <instruction> [--automatic yes]
  goal-status <goal-id> --revision n --state active|paused|complete|blocked [--evidence text]
  goal-budget <goal-id> --revision n [--max-tokens n] [--max-cost-usd amount]
  compact <run-id>
  serve [--cd directory] [--profile name]
  project --workspace <id>
  bind --workspace <id> --path <absolute-directory>
  usage <run-id>
  title <run-id> --title <new-title>
  output <run-id> --output-id <id> [--offset n] [--limit n]
  diagnose [--format json] [--check-terminal-sandbox]
  mcp-list [--cd directory] [--profile name]
  mcp-inspect <server-name> [--cd directory] [--profile name]
  mcp-serve --workspace id [--url origin]
  run <prompt|-> [--workspace id] [--box id] [--permission ask|workspace|full] [--mode execute|plan] [--output-schema file] [--reasoning-effort level] [--model id-or-alias | --route name] [--require-terminal-sandbox]
  list [--workspace id]
  tree [--workspace id]
  show <run-id>
  events <run-id>
  cancel <run-id>
  retry <run-id>
  export <run-id> --format json|md|html [--view archive|share]
  share <run-id>
  revoke-share <share-token>
  import <archive.json>
  search <text> [--workspace id]
  resume [run-id] [--workspace id] --prompt <new-instruction> [--model id-or-alias]
  resume <run-id> --preview
  fork <run-id> (--message-id <message-id> | --message <zero-based-index>) --prompt <new-instruction>
  steer <run-id> --prompt <new-instruction>
  steering <run-id>
  withdraw-steer <run-id> --instruction <instruction-id>
  respond <run-id> --request <request-id> --decision allow-once|deny
  respond <run-id> --request <request-id> --answers '{"field":"answer"}'
  help [command]
  version [--format json]
`.trim().split("\n").map(line => line.trim());
const helpGroups = [
  ["Service and projects", "serve", "status", "models", "diagnose", "project", "bind"],
  ["MCP tools", "mcp-list", "mcp-inspect", "mcp-serve"],
  ["Run and interact", "chat", "run", "events", "cancel", "respond", "steer", "steering", "withdraw-steer", "jobs", "children"],
  ["History and archives", "list", "show", "search", "tree", "resume", "fork", "retry", "title", "compact", "export", "import", "share", "revoke-share"],
  ["Inspect and restore", "audit", "output", "usage", "stats", "checkpoints", "restore", "restore-run", "restores"],
  ["Goals", "goals", "goal", "goal-create", "goal-next", "goal-status", "goal-budget"],
  ["Help and version", "help", "version"],
];
const generalHelp = `Usage: harness <command> [arguments]

${helpGroups.map(([group, ...names]) =>
  group + "\n" + usageLines.filter(line => names.includes(line.split(" ")[0])).map(line => "  " + line).join("\n"),
).join("\n\n")}

Use harness help <command> for command options.
Set HARNESS_URL to reuse a local service origin across commands. --url overrides it.
Start the local service first: npm start. '-' reads a UTF-8 prompt from stdin.
Approvals require an explicit respond command.
Exit codes: 0 success, 1 failed/unavailable, 2 usage, 130 interrupted.
`;
function commandHelp(command?: string) {
  if (!command || !commands.includes(command)) return generalHelp;
  const usage = usageLines.filter(line => line.split(" ")[0] === command)
    .map(line => "  harness " + line).join("\n");
  const options = commandOptions[command].map(option => "--" + option).join(", ");
  const format = !commandOptions[command].includes("format") ? "" :
    command === "export" ? "\nFormats: json, md, html.\n" : "\nFormats: text, json, ndjson.\n";
  const service = commandOptions[command].includes("url") ? "\nService origin: --url overrides HARNESS_URL. Default: http://127.0.0.1:4173.\n" : "";
  return `Usage:\n${usage}\n${options ? "\nOptions: " + options + "\n" : ""}${format}${service}`;
}
type Args = {
  command: string;
  prompt?: string;
  id?: string;
  workspace?: string;
  box?: string;
  permission: "ask" | "workspace" | "full";
  format: "text" | "json" | "ndjson" | "md" | "html";
  url: string;
  request?: string;
  decision?: string;
  answers?: string;
  message?: string;
  "message-id"?: string;
  "output-id"?: string;
  offset?: string;
  limit?: string;
  title?: string;
  path?: string;
  cd?: string;
  profile?: string;
  resume?: string;
  preview?: boolean;
  mode?: "execute" | "plan";
  "job-id"?: string;
  view?: "archive" | "share";
  checkpoint?: string;
  direction?: "undo" | "redo";
  confirm?: string;
  from?: string;
  receipt?: string;
  revision?: string;
  round?: string;
  "max-rounds"?: string;
  state?: string;
  evidence?: string;
  "completion-file"?: string;
  sha256?: string;
  automatic?: "yes";
  "max-tokens"?: string;
  "max-cost-usd"?: string;
  parent?: string;
  instruction?: string;
  "output-schema"?: string;
  "reasoning-effort"?: string;
  model?: string;
  route?: string;
  "require-terminal-sandbox"?: true;
  "check-terminal-sandbox"?: true;
};
export function parseHarnessArgs(argv: string[], serviceOrigin?: string): Args {
  const input = [...argv];
  const command = input.shift() ?? "help";
  const result: Args = {
    command:
      command === "--help"
        ? "help"
        : command === "--version"
          ? "version"
          : command,
    format: "text",
    url: "http://127.0.0.1:4173",
    permission: "ask",
  };
  if (!commands.includes(result.command)) throw new Error("Unknown command");
  if (result.command !== "help" && input.length === 1 && input[0] === "--help")
    return { ...result, command: "help", id: result.command };
  const options = new Set([
    "mode",
    "job-id",
    "workspace",
    "box",
    "permission",
    "format",
    "url",
    "request",
    "decision",
    "answers",
    "prompt",
    "message",
    "message-id",
    "output-id",
    "offset",
    "limit",
    "title",
    "path",
    "cd",
    "profile",
    "resume",
    "view",
    "checkpoint",
    "direction",
    "confirm",
    "from",
    "receipt",
    "revision",
    "round",
    "max-rounds",
    "state",
    "evidence",
    "completion-file",
    "sha256",
    "automatic",
    "max-tokens",
    "max-cost-usd",
    "parent",
    "instruction",
    "output-schema",
    "reasoning-effort",
    "model",
    "route",
  ]);
  const seen = new Set<string>();
  for (let i = 0; i < input.length; i++) {
    const value = input[i];
    if (value.startsWith("--")) {
      const name = value.slice(2);
      if ((name === "preview" || name === "require-terminal-sandbox" || name === "check-terminal-sandbox") && !seen.has(name)) {
        seen.add(name);
        result[name] = true;
        continue;
      }
      const next = input[++i];
      if (
        !options.has(name) ||
        seen.has(name) ||
        !next ||
        next.startsWith("--")
      )
        throw new Error("Invalid option: " + value);
      if (name === "prompt" && result.prompt !== undefined)
        throw new Error("Prompt was specified more than once");
      seen.add(name);
      Object.assign(result, { [name]: next });
    } else {
      const key = result.command === "run" ? "prompt" : "id";
      if (result[key]) throw new Error("Unexpected argument: " + value);
      result[key] = value;
    }
  }
  if (
    !["ask", "workspace", "full"].includes(result.permission) ||
    !(result.command === "export" ? ["json", "md", "html"] : ["text", "json", "ndjson"]).includes(result.format)
  )
    throw new Error("Invalid permission or format");
  if (
    ["status", "models", "diagnose", "version", "list", "tree", "project", "bind", "serve", "chat", "mcp-list"].includes(result.command) &&
    result.id
  )
    throw new Error("Unexpected positional argument");
  if ([...seen].some((name) => !commandOptions[result.command].includes(name)))
    throw new Error("Option is not supported by this command");
  if (result["reasoning-effort"] !== undefined && !isReasoningEffort(result["reasoning-effort"]))
    throw new Error("Invalid reasoning effort");
  if (result.command === "help" && result.id && !commands.includes(result.id)) throw new Error("Unknown help topic: " + result.id);
  if (result.command === "mcp-inspect" && !/^[a-zA-Z0-9_-]{1,32}$/.test(result.id ?? ""))
    throw new Error("MCP inspect requires a configured server name");
  if (result.command === "mcp-serve" && (result.id || !result.workspace?.trim() || result.workspace.length > 256))
    throw new Error("MCP serving requires an explicit workspace");
  if (!seen.has("url") && commandOptions[result.command].includes("url") && serviceOrigin !== undefined)
    result.url = serviceOrigin;
  const url = new URL(result.url);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("URL must be a local HTTP service origin");
  result.url = url.origin;
  if (result.mode !== undefined && !["execute", "plan"].includes(result.mode)) throw new Error("Invalid run mode");
  if (result.view !== undefined && !["archive", "share"].includes(result.view)) throw new Error("Invalid export view");
  if (result.receipt !== undefined && !/^[a-f\d-]{36}$/.test(result.receipt)) throw new Error("Invalid receipt ID");
  const positive = (value: string | undefined) => /^\d+$/.test(value ?? "") && Number.isSafeInteger(Number(value)) && Number(value) > 0;
  if (["goals", "goal-create"].includes(result.command) && result.id) throw new Error("Unexpected positional argument");
  if (result.command === "goal-create" && (!result.workspace?.trim() || !result.prompt?.trim() ||
      (result["max-rounds"] !== undefined && (!positive(result["max-rounds"]) || Number(result["max-rounds"]) > 100))))
    throw new Error("Goal creation requires workspace, objective and a valid round limit");
  if (["goal", "goal-next", "goal-status", "goal-budget"].includes(result.command) && !/^[a-f\d-]{36}$/.test(result.id ?? ""))
    throw new Error("Invalid goal ID");
  if (result.command === "goal-next" && (!positive(result.revision) || !positive(result.round) || !result.prompt?.trim()))
    throw new Error("Goal next requires revision, round and instruction");
  if ((result["completion-file"] !== undefined || result.sha256 !== undefined) &&
      (!result["completion-file"]?.trim() || !/^[a-f0-9]{64}$/.test(result.sha256 ?? "")))
    throw new Error("Completion file and SHA-256 must be supplied together");
  if (result.automatic !== undefined && result.automatic !== "yes") throw new Error("Automatic continuation requires --automatic yes");
  if (result.parent !== undefined && !/^[a-f\d-]{36}$/.test(result.parent)) throw new Error("Invalid parent goal ID");
  if (result.command === "withdraw-steer" && !/^[a-f\d-]{36}$/.test(result.instruction ?? ""))
    throw new Error("Invalid steering instruction ID");
  if (result["max-tokens"] !== undefined && (!positive(result["max-tokens"]) || Number(result["max-tokens"]) > 1_000_000_000))
    throw new Error("Invalid goal token budget");
  if (result["max-cost-usd"] !== undefined &&
      (!Number.isFinite(Number(result["max-cost-usd"])) || Number(result["max-cost-usd"]) <= 0 || Number(result["max-cost-usd"]) > 1_000_000))
    throw new Error("Invalid goal cost budget");
  if (result.command === "goal-status" && (!positive(result.revision) || !["active", "paused", "complete", "blocked"].includes(result.state ?? "")))
    throw new Error("Goal status requires revision and state");
  if (result.command === "goal-budget" && (!positive(result.revision) || (!result["max-tokens"] && !result["max-cost-usd"])))
    throw new Error("Goal budget requires revision and a new limit");
  if (["restore", "restore-run"].includes(result.command) &&
      ((result.command === "restore" && !/^[a-f\d-]{36}$/.test(result.checkpoint ?? "")) ||
        (result.from !== undefined && !/^[a-f\d-]{36}$/.test(result.from)) ||
        (result.direction !== undefined && !["undo", "redo"].includes(result.direction)) ||
        (result.confirm !== undefined && !/^[a-f0-9]{64}$/.test(result.confirm))))
    throw new Error("Invalid checkpoint, direction or confirmation");
  if (result.command === "revoke-share" && !/^[a-f0-9]{48}$/.test(result.id ?? "")) throw new Error("Invalid share token");
  if (result["job-id"] && !/^[a-f\d-]{36}$/.test(result["job-id"]!)) throw new Error("Invalid job ID");
  if (result.resume && !/^[a-f\d-]{36}$/.test(result.resume)) throw new Error("Invalid resume run ID");
  if (result.resume && (seen.has("workspace") || seen.has("permission")))
    throw new Error("Chat resume uses the saved workspace and permission; do not specify overrides");
  if (["project", "bind"].includes(result.command) && (!result.workspace?.trim() || result.workspace.length > 256))
    throw new Error("An explicit workspace is required");
  if (result.command === "bind" && !result.path?.trim()) throw new Error("Bind requires --path");
  if (result.command === "search" && (!result.id?.trim() || result.id.length > 1000))
    throw new Error("Search requires 1–1000 characters");
  if (result.command === "import" && !result.id?.trim())
    throw new Error("Missing archive file");
  if (result.command === "run" && !result.prompt?.trim())
    throw new Error("Missing prompt");
  if (
    [
      "show",
      "audit",
      "jobs",
      "children",
      "checkpoints",
      "restore",
      "restore-run",
      "restores",
      "usage",
      "compact",
      "title",
      "output",
      "export",
      "share",
      "events",
      "cancel",
      "retry",
      "respond",
      "resume",
      "fork",
      "steer",
      "steering",
      "withdraw-steer",
    ].includes(result.command) &&
    !(result.command === "resume" && !result.id && result.workspace?.trim()) &&
    !/^[a-f\d-]{36}$/.test(result.id ?? "")
  )
    throw new Error("Missing or invalid run id");
  if (result.command === "fork") {
    if (result["message-id"] !== undefined ? !result["message-id"]?.trim() || result.message !== undefined :
      !/^\d+$/.test(result.message ?? "") || !Number.isSafeInteger(Number(result.message)))
      throw new Error("Fork requires --message-id or --message with a nonnegative transcript index");
  }
  if (result.command === "title" && (!result.title?.trim() || result.title.length > 200))
    throw new Error("Title requires 1–200 characters");
  if (result.command === "output" && (!/^[a-f\d]{64}$/.test(result["output-id"] ?? "") ||
      !Number.isSafeInteger(Number(result.offset ?? 0)) || Number(result.offset ?? 0) < 0 ||
      !Number.isSafeInteger(Number(result.limit ?? 3000)) || Number(result.limit ?? 3000) < 1 || Number(result.limit ?? 3000) > 3000))
    throw new Error("Output requires a valid ID, nonnegative offset and limit 1–3000");
  if (result.preview && (!result.id || ["prompt", "workspace", "mode", "model"].some(name => seen.has(name))))
    throw new Error("Resume preview requires a run ID without continuation options");
  if (!result.preview && ["resume", "steer", "fork"].includes(result.command) && !result.prompt?.trim())
    throw new Error("Resume requires --prompt");
  if (
    result.command === "respond" &&
    (!result.request ||
      !!result.decision === !!result.answers ||
      (result.decision && !["allow-once", "deny"].includes(result.decision)))
  )
    throw new Error("Specify request and one decision or answers object");
  if (result.answers) {
    const answers = JSON.parse(result.answers);
    if (
      !answers ||
      Array.isArray(answers) ||
      typeof answers !== "object" ||
      Object.values(answers).some((v) => typeof v !== "string")
    )
      throw new Error("Answers must be a string map");
  }
  return result;
}

export async function harnessCli(argv: string[]): Promise<number> {
  let args: Args;
  try {
    args = parseHarnessArgs(
      argv.length === 0 && process.stdin.isTTY && process.stdout.isTTY ? ["chat"] : argv,
      process.env.HARNESS_URL,
    );
  } catch (error) {
    process.stderr.write(String((error as Error).message) + "\n" + commandHelp(argv[0]));
    return 2;
  }
  if (args.command === "help") {
    process.stdout.write(commandHelp(args.id));
    return 0;
  }
  if (args.command === "chat") {
    try { const { terminalChat } = await import("../../clients/terminal/chat"); return await terminalChat(args); }
    catch (error) { process.stderr.write((error as Error).message + "\n"); return 2; }
  }
  if (args.command === "serve") {
    const { serveNative } = await import("../service/app");
    return serveNative({ cwd: args.cd, profile: args.profile });
  }
  if (args.command === "mcp-serve") {
    const { serveMcp } = await import("../service/mcp");
    return serveMcp(args.url, args.workspace!);
  }
  if (args.command === "mcp-list" || args.command === "mcp-inspect") {
    try {
      const { nativeConfig } = await import("../service/config");
      const config = await nativeConfig({ cwd: args.cd, profile: args.profile });
      const servers = config.mcpServers ?? [];
      if (args.command === "mcp-list") {
        process.stdout.write(JSON.stringify(servers.map(server => ({
          name: server.name, transport: server.transport ?? "stdio", enabled: server.enabled !== false,
          allowTools: server.allowTools ?? null, required: server.required === true,
          resources: server.resources === true, prompts: server.prompts === true,
          maxResponseBytes: server.maxResponseBytes ?? 8 * 1024 * 1024,
        })), null, 2) + "\n");
        return 0;
      }
      const server = servers.find(entry => entry.name === args.id);
      if (!server) throw new Error("MCP server is not configured");
      const { McpConnections } = await import("../kernel/mcp");
      const connections = new McpConnections();
      let status: string | undefined;
      try {
        await connections.connect([server], config.cwd, AbortSignal.timeout(25000), result => {
          status = result.status;
          process.stdout.write(JSON.stringify(result, null, 2) + "\n");
        }, { enforceRequired: false });
      } finally {
        await connections.close();
      }
      return status === "ready" ? 0 : 1;
    } catch (error) {
      process.stderr.write(terminalText((error as Error).message) + "\n");
      return 1;
    }
  }
  if (args.command === "version") {
    process.stdout.write(
      args.format === "text"
        ? harnessVersion + "\n"
        : JSON.stringify({ schemaVersion: 1, version: harnessVersion }) + "\n",
    );
    return 0;
  }
  if (args.command === "diagnose") {
    try {
      const { nativeConfig } = await import("../service/config");
      const { configDiagnostics } = await import("./diagnostics");
      const config = await nativeConfig({ cwd: args.cd, profile: args.profile });
      const diagnostics = configDiagnostics(config);
      if (args["check-terminal-sandbox"]) {
        const { checkTerminalSandbox } = await import("../world/terminal/terminal.mjs");
        const status = await checkTerminalSandbox(config.terminalSandboxImage);
        process.stdout.write(JSON.stringify({ ...diagnostics, terminalSandboxCheck: status }, null, 2) + "\n");
        return status === "ready" ? 0 : 1;
      }
      process.stdout.write(JSON.stringify(diagnostics, null, 2) + "\n");
      return 0;
    } catch (error) {
      process.stderr.write((error as Error).message + "\n");
      return 1;
    }
  }
  let ownedId: string | undefined;
  const controller = new AbortController();
  const api = async (path: string, method = "GET", body?: unknown) => {
    const response = await serviceFetch(args.url + "/api/harness/" + path, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error((await response.text()).slice(0, 1000));
    return response.json();
  };
  const interrupt = () => {
    controller.abort();
    if (args.prompt === "-") process.stdin.destroy();
    if (ownedId) void api(`runs/${ownedId}/cancel`, "POST").catch(() => {});
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const output = (value: unknown) =>
    process.stdout.write(JSON.stringify(value) + "\n");
  const event = (row: RunEvent, runId?: string) => {
    if (args.format === "ndjson") output(row);
    else if (args.format === "text") {
      if (row.event.type === "text") process.stdout.write(terminalText(row.event.text));
      else if (row.event.type === "activity" && (row.event.toolName || /^Model step \d+$/.test(row.event.label))) {
        const name = row.event.toolName ? `Tool ${row.event.toolName}` : row.event.label;
        process.stderr.write(terminalText(`\n${name}: ${row.event.status}\n`));
      }
      else if (row.event.type === "error")
        process.stderr.write(terminalText(row.event.message) + "\n");
      else if (
        row.event.type === "request" &&
        row.event.request.status === "pending"
      ) {
        const request = row.event.request;
        if (request.kind !== "approval") {
          process.stderr.write(`\nPending request: ${JSON.stringify(request)}\n`);
          return;
        }
        const safeRequestId = /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/.test(request.id);
        const lines = [
          `Approval required: ${request.title}`,
          `Request ID: ${safeRequestId ? request.id : JSON.stringify(request.id)}`,
          request.description,
        ];
        if (request.command) lines.push(`Command: ${request.command}`);
        if (request.error) lines.push(`Error: ${request.error}`);
        lines.push(`In another terminal, use ${cliCommandPrefix()} respond to approve once or deny this request.`);
        if (runId && /^[a-f\d-]{36}$/.test(runId) && safeRequestId) {
          const respond = `${cliCommandPrefix()} respond "${runId}" --request "${request.id}" --url "${args.url}" --decision`;
          lines.push(`  ${respond} allow-once`, `  ${respond} deny`);
        } else {
          lines.push("See harness help respond for the run ID, request ID, and decision options.");
        }
        process.stderr.write(terminalText(`\n${lines.join("\n")}\n`));
      }
    }
  };
  try {
    if (args.command === "import") {
      const file = await readFile(resolve(args.id!));
      if (file.length > 4 * 1024 * 1024) throw new Error("Archive exceeds 4 MiB import limit");
      output(await api("runs/import", "POST", JSON.parse(file.toString("utf8"))));
      return 0;
    }
    if (args.command === "project" || args.command === "bind") {
      output(await api("project?workspaceId=" + encodeURIComponent(args.workspace!),
        args.command === "bind" ? "PUT" : "GET", args.command === "bind" ? { path: args.path } : undefined));
      return 0;
    }
    if (args.command === "search") {
      const query = new URLSearchParams({ q: args.id! });
      if (args.workspace) query.set("workspaceId", args.workspace);
      output(await api("runs/search?" + query));
      return 0;
    }
    if (args.command === "status") {
      output(await api("status"));
      return 0;
    }
    if (args.command === "models") {
      output(await api("models"));
      return 0;
    }
    if (args.command === "tree") {
      output(await api("runs/tree" + (args.workspace ? "?workspaceId=" + encodeURIComponent(args.workspace) : "")));
      return 0;
    }
    if (args.command === "goals") {
      output(await api("goals" + (args.workspace ? "?workspaceId=" + encodeURIComponent(args.workspace) : "")));
      return 0;
    }
    if (args.command === "goal-create") {
      output(await api("goals", "POST", { workspaceId: args.workspace, objective: args.prompt, primaryRoute: args.route, requireTerminalSandbox: args["require-terminal-sandbox"], maxRounds: args["max-rounds"] ? Number(args["max-rounds"]) : undefined,
        parentId: args.parent,
        maxTokens: args["max-tokens"] ? Number(args["max-tokens"]) : undefined,
        maxCostUsd: args["max-cost-usd"] ? Number(args["max-cost-usd"]) : undefined,
        completion: args["completion-file"] ? { path: args["completion-file"], sha256: args.sha256 } : undefined }));
      return 0;
    }
    if (["goal", "goal-next", "goal-status", "goal-budget"].includes(args.command)) {
      const route = `goals/${args.id}`;
      if (args.command === "goal") output(await api(route));
      if (args.command === "goal-next") output(await api(route + "/next", "POST", { revision: Number(args.revision), round: Number(args.round), instruction: args.prompt,
        automatic: args.automatic === "yes" ? true : undefined }));
      if (args.command === "goal-status") output(await api(route + "/status", "POST", { revision: Number(args.revision), status: args.state, evidence: args.evidence }));
      if (args.command === "goal-budget") output(await api(route + "/budget", "POST", {
        revision: Number(args.revision), maxTokens: args["max-tokens"] ? Number(args["max-tokens"]) : undefined,
        maxCostUsd: args["max-cost-usd"] ? Number(args["max-cost-usd"]) : undefined,
      }));
      return 0;
    }
    if (args.command === "stats") {
      output(await api("stats" + (args.workspace ? "?workspaceId=" + encodeURIComponent(args.workspace) : "")));
      return 0;
    }
    if (args.command === "list") {
      output(
        await api(
          "runs" +
            (args.workspace
              ? "?workspaceId=" + encodeURIComponent(args.workspace)
              : ""),
        ),
      );
      return 0;
    }
    let id = args.id;
    if (args.command === "resume" && !id) {
      const latest = await api("runs/latest?workspaceId=" + encodeURIComponent(args.workspace!));
      id = latest.id;
    }
    if (args.command === "resume" && args.preview) {
      const preview: ReturnType<HarnessRuns["previewResume"]> = await api("runs/" + id + "/resume");
      if (args.format !== "text") {
        output(preview);
        return 0;
      }
      const lines = [
        `原运行 ${preview.sourceRunId}（${preview.sourceStatus}）`,
        preview.eligible ? "可发起续接。" : `无法续接。${preview.blockedReason}`,
        `工作区 ${preview.workspaceId} · 权限 ${preview.permission} · 模式 ${preview.mode}`,
        `模型 ${preview.inheritedModel ?? "使用当前默认模型"} · 排队指令 ${preview.queuedSteeringCount} 条`,
      ];
      if (preview.unknownOutcomes === null) {
        lines.push("没有可供核对的原始上下文。");
      } else if (preview.unknownOutcomes.length === 0) {
        lines.push("原始上下文中没有缺失结果的工具调用。");
      } else {
        lines.push("以下工具调用的结果未记录：");
        for (const call of preview.unknownOutcomes) {
          lines.push(`  - ${call.toolName}（调用 ${call.callId}，消息索引 ${call.messageIndex}）`);
          if (call.targetPath) lines.push(`    请求的目标文件 ${call.targetPath}`);
        }
        lines.push("这些调用可能已产生影响。请先核对工作区或相关外部状态，再决定如何续接。");
      }
      if (preview.eligible) {
        lines.push("将示例中的新指令替换为你要执行的下一步：");
        lines.push(`  ${cliCommandPrefix()} resume "${id}" --prompt "在已核对的状态上继续" --url "${args.url}"`);
      }
      process.stdout.write(terminalText(lines.join("\n")) + "\n");
      return 0;
    }
    if (args.command === "run") {
      let prompt = args.prompt!;
      if (prompt === "-") {
        const chunks: Buffer[] = [];
        let length = 0;
        for await (const chunk of process.stdin) {
          length += chunk.length;
          if (length > 3 * 1024 * 1024) throw new Error("stdin exceeds 3 MiB");
          chunks.push(Buffer.from(chunk));
        }
        prompt = Buffer.concat(chunks).toString("utf8");
      }
      if (!prompt.trim()) throw new Error("Empty prompt");
      let outputSchema: unknown;
      if (args["output-schema"]) {
        const file = await open(resolve(args["output-schema"]), "r");
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.size > 128 * 1024)
            throw new Error("Output schema must be a file of at most 128 KiB");
          const content = await file.readFile();
          if (content.length > 128 * 1024) throw new Error("Output schema exceeds 128 KiB");
          outputSchema = JSON.parse(content.toString("utf8").replace(/^\uFEFF/, ""));
        } finally {
          await file.close();
        }
      }
      const value = await api("runs", "POST", {
        workspaceId: args.workspace ?? "cli",
        boxId: args.box ?? randomUUID(),
        permission: args.permission,
        mode: args.mode,
        outputSchema,
        reasoningEffort: args["reasoning-effort"],
        requireTerminalSandbox: args["require-terminal-sandbox"],
        model: args.model,
        primaryRoute: args.route,
        prompt,
      });
      id = ownedId = value.id;
      process.stderr.write(`Run: ${id}\n`);
    } else if (["retry", "resume", "fork", "compact"].includes(args.command)) {
      const value = await api(
        `runs/${id}/${args.command}`,
        "POST",
        args.command === "fork" ? { prompt: args.prompt, ...(args["message-id"] ? { messageId: args["message-id"] } : { messageIndex: Number(args.message) }) } : args.command === "resume" ? { prompt: args.prompt, mode: args.mode, model: args.model } : undefined,
      );
      id = ownedId = value.id;
      process.stderr.write(`Run: ${id}\n`);
    } else if (args.command === "cancel") {
      output(await api(`runs/${id}/cancel`, "POST"));
      if (args.format === "text") {
        const observed = await api(`runs/${id}`).catch(() => undefined);
        const status = typeof observed?.status === "string" ? terminalText(observed.status) : "unavailable";
        process.stderr.write(`Cancel request acknowledged. Observed run status: ${status}. The run may already have finished; check its latest status: ${cliCommandPrefix()} show "${id}" --url "${args.url}"\n`);
      }
      return 0;
    } else if (args.command === "steer") {
      const instruction = await api(`runs/${id}/steer`, "POST", { prompt: args.prompt });
      output(instruction);
      if (args.format === "text") {
        process.stderr.write(`Instruction queued. Inspect: ${cliCommandPrefix()} steering "${id}" --url "${args.url}"\n`);
        process.stderr.write(`Withdraw while queued: ${cliCommandPrefix()} withdraw-steer "${id}" --instruction "${instruction.id}" --url "${args.url}"\n`);
      }
      return 0;
    } else if (args.command === "steering") {
      output(await api(`runs/${id}/steer`));
      return 0;
    } else if (args.command === "withdraw-steer") {
      output(await api(`runs/${id}/steer`, "DELETE", { instructionId: args.instruction }));
      if (args.format === "text") process.stderr.write("Instruction withdrawn; it will not be delivered.\n");
      return 0;
    } else if (args.command === "respond") {
      output(
        await api(`runs/${id}/respond`, "POST", {
          requestId: args.request,
          response: args.decision
            ? { decision: args.decision }
            : { answers: JSON.parse(args.answers!) },
        }),
      );
      return 0;
    } else if (args.command === "share") {
      const share = await api(`runs/${id}/share`, "POST");
      output({ url: args.url + share.path, token: share.token, expiresAt: share.expiresAt });
      return 0;
    } else if (args.command === "revoke-share") {
      output(await api(`shares/${id}`, "DELETE"));
      return 0;
    } else if (args.command === "export") {
      process.stdout.write(exportRun(await api(`runs/${id}`), args.format as "json" | "md" | "html", args.view));
      return 0;
    } else if (args.command === "output") {
      output(await api(`runs/${id}/outputs/${args["output-id"]}?offset=${args.offset ?? 0}&limit=${args.limit ?? 3000}`));
      return 0;
    } else if (args.command === "restore" || args.command === "restore-run") {
      const target = args.command === "restore" ? `/${args.checkpoint}` : "";
      const result = await api(`runs/${id}/checkpoints${target}/restore`, "POST", { direction: args.direction ?? "undo", confirm: args.confirm, from: args.from });
      output(result);
      return args.confirm && result.applied !== true ? 1 : 0;
    } else if (args.command === "checkpoints") {
      output(await api(`runs/${id}/checkpoints`));
      return 0;
    } else if (args.command === "restores") {
      output(await api(`runs/${id}/restores` + (args.receipt ? "/" + args.receipt : "")));
      return 0;
    } else if (args.command === "children") {
      output(await api(`runs/${id}/children`));
      return 0;
    } else if (args.command === "jobs") {
      output(await api(`runs/${id}/jobs` + (args["job-id"] ? "/" + args["job-id"] : "")));
      return 0;
    } else if (args.command === "audit") {
      const run: HarnessRun = await api(`runs/${id}`);
      if (!run.transcript) throw new Error("Run has no transcript to audit");
      const report = auditTranscript(run.transcript); output(report);
      return report.consistent && report.unknownOutcomes.length === 0 ? 0 : 1;
    } else if (args.command === "title") {
      output(await api(`runs/${id}/title`, "POST", { title: args.title }));
      return 0;
    } else if (args.command === "usage") {
      output(await api(`runs/${id}/usage`));
      return 0;
    } else if (args.command === "show") {
      output(await api(`runs/${id}`));
      return 0;
    }
    if (controller.signal.aborted) {
      if (ownedId) await api(`runs/${ownedId}/cancel`, "POST");
      return 130;
    }
    try {
      await readRunEvents(args.url + `/api/harness/runs/${id}/events`, controller.signal, row => event(row, id));
    } catch (error) {
      if (controller.signal.aborted) return 130;
      const detail = error instanceof Error ? error.message : String(error);
      const lines = [`Unable to observe run events: ${detail}`, "The run may still be active on the service."];
      if (id && /^[a-f\d-]{36}$/.test(id)) {
        lines.push(`Reconnect: ${cliCommandPrefix()} events "${id}" --url "${args.url}"`);
      }
      process.stderr.write(terminalText(lines.join("\n")) + "\n");
      return 1;
    }
    const run: HarnessRun = await api(`runs/${id}`);
    if (args.format === "text" && !activeRun(run.status)) process.stderr.write(terminalText(`\nRun ${run.status}\n`));
    if (args.format === "json") output(run);
    if (activeRun(run.status))
      throw new Error(
        "Event stream disconnected before completion; inspect run " + id,
      );
    return run.status === "completed" ? 0 : run.status === "stopped" ? 130 : 1;
  } catch (error) {
    if (controller.signal.aborted) return 130;
    process.stderr.write((error as Error).message + "\n");
    return 1;
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  process.exitCode = await harnessCli(process.argv.slice(2));
