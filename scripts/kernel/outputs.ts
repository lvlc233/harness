import { mkdir, open } from "node:fs/promises";
import { createReadStream } from "node:fs";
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
  async readFileImage(id: string) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid file image ID");
    const handle = await open(resolve(this.directory, id + ".txt"), "r");
    try {
      const data = Buffer.alloc(1024 * 1024 + 1);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const bytes = data.subarray(0, offset);
      if (offset === data.length || createHash("sha256").update(bytes).digest("hex") !== id)
        throw new Error("File image failed integrity verification");
      return bytes.toString("utf8");
    } finally { await handle.close(); }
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
        signal.throwIfAborted();
        const stream = createReadStream(resolve(this.directory, id + ".txt"), { encoding: "utf8", signal });
        let totalChars = 0;
        let text = "";
        for await (const value of stream) {
          signal.throwIfAborted();
          const chunk = String(value);
          const start = Math.max(0, offset - totalChars);
          const end = Math.min(chunk.length, offset + limit - totalChars);
          if (end > start) text += chunk.slice(start, end);
          totalChars += chunk.length;
        }
        return JSON.stringify({
          id,
          offset,
          totalChars,
          text,
          nextOffset: offset + limit < totalChars ? offset + limit : null,
        });
      },
    };
  }
}
