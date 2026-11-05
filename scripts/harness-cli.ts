import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { harnessVersion } from "./version";
import {
  activeRun,
  type HarnessRun,
  type RunEvent,
} from "../src/domain/harness";

const commands = [
  "status",
  "run",
  "list",
  "show",
  "events",
  "cancel",
  "respond",
  "retry",
  "resume",
  "steer",
  "help",
  "version",
];
const help = `Usage: npm run harness -- <command> [arguments]
  status [--format json]
  run <prompt|-> [--workspace id] [--box id] [--permission ask|workspace|full]
  list [--workspace id]
  show|events|cancel|retry <run-id>
  resume <run-id> --prompt <new-instruction>
  steer <run-id> --prompt <new-instruction>
  respond <run-id> --request <request-id> --decision allow-once|deny
  respond <run-id> --request <request-id> --answers '{"field":"answer"}'
  --format text|json|ndjson  --url http://127.0.0.1:4173
Start the local service first: npm start. '-' reads a UTF-8 prompt from stdin.
Approvals require an explicit respond command; no implicit approval.
Exit codes: 0 success, 1 failed/unavailable, 2 usage, 130 interrupted.
`;
type Args = {
  command: string;
  prompt?: string;
  id?: string;
  workspace?: string;
  box?: string;
  permission: "ask" | "workspace" | "full";
  format: "text" | "json" | "ndjson";
  url: string;
  request?: string;
  decision?: string;
  answers?: string;
};
export function parseHarnessArgs(argv: string[]): Args {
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
  const options = new Set([
    "workspace",
    "box",
    "permission",
    "format",
    "url",
    "request",
    "decision",
    "answers",
    "prompt",
  ]);
  const seen = new Set<string>();
  for (let i = 0; i < input.length; i++) {
    const value = input[i];
    if (value.startsWith("--")) {
      const name = value.slice(2),
        next = input[++i];
      if (
        !options.has(name) ||
        seen.has(name) ||
        !next ||
        next.startsWith("--")
      )
        throw new Error("Invalid option: " + value);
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
    !["text", "json", "ndjson"].includes(result.format)
  )
    throw new Error("Invalid permission or format");
  if (
    ["status", "version", "help", "list"].includes(result.command) &&
    result.id
  )
    throw new Error("Unexpected positional argument");
  if (["status", "version"].includes(result.command)) {
    const allowed =
      result.command === "status" ? ["url", "format"] : ["format"];
    if ([...seen].some((name) => !allowed.includes(name)))
      throw new Error("Option is not supported by this command");
  }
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
  if (result.command === "run" && !result.prompt?.trim())
    throw new Error("Missing prompt");
  if (
    [
      "show",
      "events",
      "cancel",
      "retry",
      "respond",
      "resume",
      "steer",
    ].includes(result.command) &&
    !/^[a-f\d-]{36}$/.test(result.id ?? "")
  )
    throw new Error("Missing or invalid run id");
  if (["resume", "steer"].includes(result.command) && !result.prompt?.trim())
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
    args = parseHarnessArgs(argv);
  } catch (error) {
    process.stderr.write(String((error as Error).message) + "\n" + help);
    return 2;
  }
  if (args.command === "help") {
    process.stdout.write(help);
    return 0;
  }
  if (args.command === "version") {
    process.stdout.write(
      args.format === "text"
        ? harnessVersion + "\n"
        : JSON.stringify({ schemaVersion: 1, version: harnessVersion }) + "\n",
    );
    return 0;
  }
  let ownedId: string | undefined;
  const controller = new AbortController();
  const api = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(args.url + "/api/harness/" + path, {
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
  const event = (row: RunEvent) => {
    if (args.format === "ndjson") output(row);
    else if (args.format === "text") {
      if (row.event.type === "text") process.stdout.write(row.event.text);
      else if (row.event.type === "error")
        process.stderr.write(row.event.message + "\n");
      else if (
        row.event.type === "request" &&
        row.event.request.status === "pending"
      )
        process.stderr.write(
          `\nPending request: ${JSON.stringify(row.event.request)}\n`,
        );
    }
  };
  try {
    if (args.command === "status") {
      output(await api("status"));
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
      const value = await api("runs", "POST", {
        workspaceId: args.workspace ?? "cli",
        boxId: args.box ?? randomUUID(),
        permission: args.permission,
        prompt,
      });
      id = ownedId = value.id;
      process.stderr.write(`Run: ${id}\n`);
    } else if (args.command === "retry" || args.command === "resume") {
      const value = await api(
        `runs/${id}/${args.command}`,
        "POST",
        args.command === "resume" ? { prompt: args.prompt } : undefined,
      );
      id = ownedId = value.id;
      process.stderr.write(`Run: ${id}\n`);
    } else if (args.command === "cancel") {
      output(await api(`runs/${id}/cancel`, "POST"));
      return 0;
    } else if (args.command === "steer") {
      output(await api(`runs/${id}/steer`, "POST", { prompt: args.prompt }));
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
    } else if (args.command === "show") {
      output(await api(`runs/${id}`));
      return 0;
    }
    if (controller.signal.aborted) {
      if (ownedId) await api(`runs/${ownedId}/cancel`, "POST");
      return 130;
    }
    const response = await fetch(args.url + `/api/harness/runs/${id}/events`, {
      signal: controller.signal,
    });
    if (!response.ok || !response.body)
      throw new Error("Unable to read run events");
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      pending += decoder.decode(chunk, { stream: true });
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (line) event(JSON.parse(line));
      }
    }
    const run: HarnessRun = await api(`runs/${id}`);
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
