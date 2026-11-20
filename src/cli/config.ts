/**
 * 入口的配置：全部从环境变量和命令行来，读不明白就直接说清楚缺什么。
 */
import { join } from "node:path";

export const providers = ["openai-chat", "openai-responses", "anthropic"] as const;
export type ProviderName = typeof providers[number];
export const modes = ["agent", "answer"] as const;
export type ModeName = typeof modes[number];

export type RunConfig = Readonly<{
  provider: ProviderName;
  model: string;
  apiKey: string;
  input: string;
  workspace: string;
  dataDir: string;
  mode: ModeName;
  endpoint?: string;
  maxOutputTokens?: number;
  instructions?: string;
  skillsDir?: string;
  session?: string;
  verbose: boolean;
}>;

type Args = Readonly<{
  input: string;
  session?: string;
  mode?: ModeName;
  dir?: string;
  workspace?: string;
  verbose: boolean;
}>;

export function parseArgs(argv: readonly string[]): Args {
  const words: string[] = [];
  let session: string | undefined;
  let mode: ModeName | undefined;
  let dir: string | undefined;
  let workspace: string | undefined;
  let verbose = false;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--verbose") { verbose = true; continue; }
    if (arg === "--session" || arg === "--dir" || arg === "--workspace" || arg === "--mode") {
      const value = argv[++index];
      if (value === undefined || value.startsWith("--")) throw new TypeError(`${arg} 后面要跟一个值`);
      if (arg === "--session") session = value;
      else if (arg === "--dir") dir = value;
      else if (arg === "--workspace") workspace = value;
      else {
        if (!modes.includes(value as ModeName)) throw new TypeError(`不认识的模式：${value}（可选 ${modes.join("、")}）`);
        mode = value as ModeName;
      }
      continue;
    }
    if (arg.startsWith("--")) throw new TypeError(`不认识的参数：${arg}`);
    words.push(arg);
  }

  if (words[0] === "run") words.shift();
  const input = words.join(" ").trim();
  if (!input) throw new TypeError('要一句话，例如：harness run "看一下这个项目"');

  return {
    input,
    verbose,
    ...(session === undefined ? {} : { session }),
    ...(mode === undefined ? {} : { mode }),
    ...(dir === undefined ? {} : { dir }),
    ...(workspace === undefined ? {} : { workspace }),
  };
}

export function readConfig(env: NodeJS.ProcessEnv, argv: readonly string[]): RunConfig {
  const args = parseArgs(argv);

  const provider = (env.HARNESS_PROVIDER?.trim() || "openai-chat") as ProviderName;
  if (!providers.includes(provider))
    throw new TypeError(`不认识的供应商：${provider}（可选 ${providers.join("、")}）`);

  const model = env.HARNESS_MODEL?.trim();
  if (!model) throw new TypeError("缺 HARNESS_MODEL");

  const apiKey = (env.HARNESS_API_KEY ?? env.OPENAI_API_KEY ?? env.ANTHROPIC_API_KEY ?? "").trim();
  if (!apiKey) throw new TypeError("缺 HARNESS_API_KEY（或 OPENAI_API_KEY / ANTHROPIC_API_KEY）");

  const workspace = args.workspace ?? env.HARNESS_WORKSPACE?.trim() ?? process.cwd();
  const dataDir = args.dir ?? env.HARNESS_DIR?.trim() ?? join(workspace, ".local", "harness");

  const mode = args.mode ?? (env.HARNESS_MODE?.trim() as ModeName | undefined) ?? "agent";
  if (!modes.includes(mode)) throw new TypeError(`不认识的模式：${mode}（可选 ${modes.join("、")}）`);

  const maxOutput = env.HARNESS_MAX_TOKENS?.trim();
  let maxOutputTokens: number | undefined;
  if (maxOutput !== undefined && maxOutput !== "") {
    const value = Number(maxOutput);
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError("HARNESS_MAX_TOKENS 必须是正整数");
    maxOutputTokens = value;
  }

  const instructions = env.HARNESS_INSTRUCTIONS?.trim();
  const skillsDir = env.HARNESS_SKILLS?.trim();
  const endpoint = env.HARNESS_ENDPOINT?.trim();
  const session = args.session ?? env.HARNESS_SESSION?.trim();

  return {
    provider,
    model,
    apiKey,
    input: args.input,
    workspace,
    dataDir,
    mode,
    verbose: args.verbose,
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(instructions ? { instructions } : {}),
    ...(skillsDir ? { skillsDir } : {}),
    ...(endpoint ? { endpoint } : {}),
    ...(session ? { session } : {}),
  };
}
