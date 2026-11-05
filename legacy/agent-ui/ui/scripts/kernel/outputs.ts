import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { atomicFileWrite } from "../atomic-file";
import type { KernelTool } from "./runtime";

/** Immutable, project-scoped output records, separate from editable project files. */
export class OutputStore {
  private directory: string;
  constructor(storage: string, cwd: string) {
    this.directory = resolve(
      storage,
      "outputs",
      createHash("sha256").update(resolve(cwd)).digest("hex"),
    );
  }
  async preserve(text: string, signal: AbortSignal) {
    signal.throwIfAborted();
    await mkdir(this.directory, { recursive: true });
    const id = createHash("sha256").update(text).digest("hex");
    await atomicFileWrite(resolve(this.directory, id + ".txt"), text, {
      signal,
    });
    return id;
  }
  tool(): KernelTool {
    return {
      name: "read_output",
      description:
        "Read a retained tool output by its output ID. Character offsets permit pagination without repeating the original operation.",
      approval: false,
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", pattern: "^[a-f0-9]{64}$" },
          offset: { type: "integer", minimum: 0 },
          limit: { type: "integer", minimum: 1, maximum: 3000 },
        },
        required: ["id"],
        additionalProperties: false,
      },
      execute: async (input, signal) => {
        const id = String(input.id),
          offset = Number(input.offset ?? 0),
          limit = Number(input.limit ?? 3000);
        if (
          !/^[a-f0-9]{64}$/.test(id) ||
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          !Number.isSafeInteger(limit) ||
          limit < 1 ||
          limit > 3000
        )
          throw new Error("Invalid output page");
        const text = await readFile(resolve(this.directory, id + ".txt"), {
          encoding: "utf8",
          signal,
        });
        return JSON.stringify({
          id,
          offset,
          totalChars: text.length,
          text: text.slice(offset, offset + limit),
          nextOffset: offset + limit < text.length ? offset + limit : null,
        });
      },
    };
  }
}
