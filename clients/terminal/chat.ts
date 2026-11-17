import { createInterface } from "node:readline/promises";
import { randomUUID } from "node:crypto";
import { readRunEvents } from "../../scripts/event-reader";
import { serviceFetch } from "../../scripts/service-fetch";
import type { RequestCard } from "../../src/domain/protocol";
import { terminalText } from "./text";

export async function terminalChat(options: { url: string; workspace?: string; permission: string; resume?: string; route?: string; "require-terminal-sandbox"?: true }) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("chat requires an interactive terminal; use run - for pipelines");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let workspaceId = options.workspace ?? "terminal";
  const boxId = randomUUID();
  let previous = options.resume;
  let primaryRoute = options.route;
  let nextModel: string | undefined;
  let current: string | undefined, active: AbortController | undefined;
  const session = new AbortController();
  const api = async (path: string, body?: unknown) => {
    const response = await serviceFetch(options.url + "/api/harness/" + path, { method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error((await response.text()).slice(0, 1000));
    return response.json();
  };
  rl.on("close", () => { session.abort(); active?.abort(); });
  rl.on("SIGINT", () => {
    if (!active || active.signal.aborted) {
      rl.close();
      return;
    }
    active.abort();
    console.error("Cancelling the current turn. Press Ctrl-C again to exit.");
  });
  const answer = async (request: RequestCard, signal: AbortSignal) => {
    console.log(terminalText(`\n${request.title}\n${request.description ?? ""}`));
    let response: unknown;
    if (request.kind === "approval") {
      console.log(terminalText(request.command ?? ""));
      const decision = await rl.question("Type allow-once to approve; anything else denies: ", { signal });
      response = { decision: decision === "allow-once" ? "allow-once" : "deny" };
    } else {
      const answers: Record<string, string> = {};
      for (const field of request.fields) {
        console.log(field.options ? JSON.stringify(field.options) : "");
        while (true) {
          const value = await rl.question(terminalText(field.label) + ": ", { signal });
          if (field.required && !value.trim()) { console.log("A value is required."); continue; }
          if (field.options?.length && !field.options.some(option => option.value === value)) { console.log("Enter one of the listed option values."); continue; }
          answers[field.id] = value; break;
        }
      }
      response = { answers };
    }
    signal.throwIfAborted();
    await api(`runs/${current}/respond`, { requestId: request.id, response });
  };
  console.log("Harness terminal chat. /model <id> selects the next model. /stats shows usage. /compact summarizes context. /undo and /redo restore files. /exit closes.");
  if (previous) console.log("Continuing saved run: " + previous);
  try {
    if (previous) {
      const saved = await api(`runs/${previous}`);
      if (options.route !== undefined && options.route !== saved.primaryRoute)
        throw new Error("The requested route does not match the saved run's route.");
      if (options["require-terminal-sandbox"] && saved.metadata?.executionPolicy?.terminalBackend !== "docker")
        throw new Error("The saved run does not record a Docker terminal sandbox. Start a new chat to require it.");
      primaryRoute = saved.primaryRoute;
      workspaceId = saved.workspaceId;
    }
    while (!session.signal.aborted) {
      const prompt = await rl.question("\n> ", { signal: session.signal }).catch(error => {
        if (session.signal.aborted) return "/exit";
        throw error;
      });
      const command = prompt.trim();
      if (command === "/exit") break;
      if (!command) continue;
      if (command === "/model" || command.startsWith("/model ")) {
        const selection = command.slice("/model".length).trim();
        if (primaryRoute) {
          console.error(terminalText(`Route ${primaryRoute} binds the model for this chat. Start a new chat to choose a different route.`));
        } else if (!previous || !selection) {
          console.error("After the first turn, use /model <id-or-alias>.");
        } else {
          nextModel = selection;
          console.log(terminalText("Model requested for the next turn: " + selection));
        }
        continue;
      }
      if (command === "/stats") {
        try {
          const stats = await api("stats?workspaceId=" + encodeURIComponent(workspaceId));
          console.log(terminalText(JSON.stringify(stats, null, 2)));
        } catch (error) {
          console.error(terminalText((error as Error).message));
        }
        continue;
      }
      const restoration = /^\/(undo|redo)(?:\s+([a-f\d-]{36}))?$/.exec(command);
      if (restoration) {
        if (!previous) {
          console.error("Complete a conversation turn before restoring files.");
          continue;
        }
        const [, direction, from] = restoration;
        const route = `runs/${previous}/checkpoints/restore`;
        active = new AbortController();
        try {
          const preview = await api(route, { direction, from });
          active.signal.throwIfAborted();
          console.log("Preview. This operation changes project files and leaves conversation history intact.");
          for (const file of preview.files) {
            const action = file.replacement === null ? "Remove" : file.expected === null ? "Create" : "Replace";
            console.log(terminalText(`${action} ${file.path}\n  ${file.expected ?? "(absent)"} → ${file.replacement ?? "(absent)"}`));
          }
          const answer = await rl.question("Type confirm to apply: ", { signal: active.signal });
          if (answer !== "confirm") continue;
          active.signal.throwIfAborted();
          const result = await api(route, { direction, from, confirm: preview.confirmation });
          if (result.applied) console.log(`Restored ${result.completed.length} file(s). Receipt: ${result.operationId}`);
          else console.error(terminalText(`Restore incomplete. Receipt: ${result.operationId}. ${result.error ?? ""}`));
        } catch (error) {
          if (!active.signal.aborted) console.error(terminalText((error as Error).message));
        } finally {
          active = undefined;
        }
        continue;
      }
      const compact = command === "/compact";
      if (compact && !previous) {
        console.error("Complete a conversation turn before compacting.");
        continue;
      }
      active = new AbortController();
      const pending = new Set<Promise<void>>();
      try {
        const created = compact ? await api(`runs/${previous}/compact`, {}) :
          previous ? await api(`runs/${previous}/resume`, { prompt, model: nextModel }) : await api("runs", {
            workspaceId, boxId, prompt, permission: options.permission, primaryRoute,
            requireTerminalSandbox: options["require-terminal-sandbox"],
          });
        current = created.id;
        if (!compact) { previous = current; nextModel = undefined; }
        active.signal.throwIfAborted();
        const handled = new Set<string>();
        await readRunEvents(options.url + `/api/harness/runs/${current}/events`, active.signal, row => {
          if (row.event.type === "text") process.stdout.write(terminalText(row.event.text));
          if (compact && row.event.type === "activity" && row.event.label === "Compaction context size") {
            const size = JSON.parse(row.event.detail);
            if (Number.isSafeInteger(size.beforeEstimatedTokens) && Number.isSafeInteger(size.afterEstimatedTokens))
              console.log(`Estimated input tokens: ${size.beforeEstimatedTokens} → ${size.afterEstimatedTokens}`);
          }
          if (row.event.type === "error") console.error(terminalText(row.event.message));
          if (row.event.type === "request" && row.event.request.status === "pending" && !handled.has(row.event.request.id)) {
            handled.add(row.event.request.id);
            const task = answer(row.event.request, active!.signal).catch(error => { if (!active?.signal.aborted) console.error(terminalText(error.message)); });
            pending.add(task); void task.finally(() => pending.delete(task));
          }
        });
        if (compact && (await api(`runs/${current}`)).status === "completed") previous = current;
      } catch (error) { if (!active.signal.aborted) console.error(terminalText((error as Error).message)); }
      finally {
        const wasCancelled = active.signal.aborted;
        active.abort();
        if (wasCancelled && current) await api(`runs/${current}/cancel`, {}).catch(error => console.error(terminalText("Cancellation was not confirmed: " + error.message)));
        await Promise.allSettled(pending); active = undefined; current = undefined;
      }
    }
  } finally { rl.close(); }
  return 0;
}
