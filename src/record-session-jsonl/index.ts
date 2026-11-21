/**
 * 文件介质：一条记录一个 jsonl 文件，一行一条事件。
 *
 * 只负责"读回、追加、刷、重写"；会话怎么投影是 record-session 的事。
 * 读到崩溃留下的截断尾时只丢最后一条残缺行，并把文件原子重写成健康前缀；
 * 中间行坏了就明确报错，不静默吞。
 */
import fs from "node:fs"
import path from "node:path"
import type { RecordId } from "../ids/index.ts"
import type { RecordEvent, RecordPersistence } from "../record/index.ts"

export interface JsonlOptions {
  /** 每次 flush 是否 fsync；默认开。 */
  readonly fsync?: boolean
}

export class JsonlRecordPersistence implements RecordPersistence {
  constructor(
    readonly dir: string,
    private readonly options: JsonlOptions = {},
  ) {
    fs.mkdirSync(dir, { recursive: true })
  }

  load(id: RecordId): readonly RecordEvent[] | undefined {
    const file = this.fileOf(id)
    if (!fs.existsSync(file)) return undefined
    const text = fs.readFileSync(file, "utf8")
    if (text.length === 0) return []
    const lines = text.split("\n")
    // 正常收尾的文件以换行结束；split 会多出一个空串，去掉它。
    if (lines.at(-1) === "") lines.pop()

    const events: RecordEvent[] = []
    let repaired = false
    for (const [index, line] of lines.entries()) {
      const isLast = index === lines.length - 1
      if (line.trim() === "") {
        if (isLast) { repaired = true; break }
        throw new Error(`记录 ${id} 第 ${index + 1} 行是空行`)
      }
      let event: RecordEvent
      try {
        event = JSON.parse(line) as RecordEvent
      } catch {
        if (isLast) { repaired = true; break }
        throw new Error(`记录 ${id} 第 ${index + 1} 行不是合法 JSON`)
      }
      if (event.seq !== events.length) {
        if (isLast) { repaired = true; break }
        throw new Error(`记录 ${id} 第 ${index + 1} 行序号不连续：期望 ${events.length}，实际 ${event.seq}`)
      }
      events.push(event)
    }
    if (repaired) this.rewrite(id, events)
    return events
  }

  append(id: RecordId, events: readonly RecordEvent[]): void {
    if (events.length === 0) return
    fs.appendFileSync(this.fileOf(id), serialize(events))
  }

  flush(id: RecordId): void {
    if (this.options.fsync === false) return
    const file = this.fileOf(id)
    if (!fs.existsSync(file)) return
    const handle = fs.openSync(file, "r+")
    try {
      fs.fsyncSync(handle)
    } finally {
      fs.closeSync(handle)
    }
  }

  /** 用给定事件原子替换整条记录（压缩、截断修复用）。 */
  rewrite(id: RecordId, events: readonly RecordEvent[]): void {
    const file = this.fileOf(id)
    const temporary = `${file}.tmp-${process.pid}`
    const handle = fs.openSync(temporary, "w")
    try {
      fs.writeSync(handle, serialize(events))
      fs.fsyncSync(handle)
    } finally {
      fs.closeSync(handle)
    }
    fs.renameSync(temporary, file)
  }

  private fileOf(id: RecordId): string {
    return path.join(this.dir, `${id}.jsonl`)
  }
}

function serialize(events: readonly RecordEvent[]): string {
  return events.map(event => JSON.stringify(event) + "\n").join("")
}
