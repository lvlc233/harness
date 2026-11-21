/**
 * 文件介质：一条记录一个 jsonl 文件，一行一条事件。
 *
 * 只负责"读回、追加、刷"；会话怎么投影是 record-session 的事。
 * 读取时校验序号连续：文件被截断或手改过就明确报错，不静默吞。
 */
import fs from "node:fs"
import path from "node:path"
import type { RecordId } from "../ids/index.ts"
import type { RecordEvent, RecordPersistence } from "../record/index.ts"

export class JsonlRecordPersistence implements RecordPersistence {
  constructor(readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true })
  }

  load(id: RecordId): readonly RecordEvent[] | undefined {
    const file = this.fileOf(id)
    if (!fs.existsSync(file)) return undefined
    const text = fs.readFileSync(file, "utf8")
    const events: RecordEvent[] = []
    for (const [index, line] of text.split("\n").entries()) {
      if (line.trim().length === 0) continue
      const event = JSON.parse(line) as RecordEvent
      if (event.seq !== events.length) {
        throw new Error(`记录 ${id} 第 ${index + 1} 行序号不连续：期望 ${events.length}，实际 ${event.seq}`)
      }
      events.push(event)
    }
    return events
  }

  append(id: RecordId, events: readonly RecordEvent[]): void {
    if (events.length === 0) return
    fs.appendFileSync(this.fileOf(id), events.map(event => JSON.stringify(event) + "\n").join(""))
  }

  private fileOf(id: RecordId): string {
    return path.join(this.dir, `${id}.jsonl`)
  }
}
