import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { JsonlRecordPersistence } from "../src/record-session-jsonl/index.ts"
import { recordId } from "../src/ids/index.ts"
import type { RecordEvent } from "../src/record/index.ts"

function withDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "harness-jsonl-durable-"))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function event(seq: number): RecordEvent {
  return { seq: seq as never, time: 1000 + seq, type: "test/note", data: { text: "第" + seq } }
}

test("落盘：追加后 flush 触发 fsync，读回一致", () => {
  withDir(dir => {
    const persistence = new JsonlRecordPersistence(dir)
    persistence.append(recordId("a"), [event(0), event(1)])
    persistence.flush(recordId("a"))
    const events = persistence.load(recordId("a"))
    assert.deepEqual(events?.map(item => item.seq), [0, 1])
  })
})

test("崩溃截断尾：只丢残缺的最后一行，文件被原子修好", () => {
  withDir(dir => {
    const persistence = new JsonlRecordPersistence(dir)
    persistence.append(recordId("b"), [event(0), event(1)])
    // 模拟写到一半崩溃：最后一行既没有换行也不是合法 JSON
    appendFileSync(join(dir, "b.jsonl"), '{"seq":2,"time":1002,"type":"test/no')
    const events = persistence.load(recordId("b"))
    assert.deepEqual(events?.map(item => item.seq), [0, 1])
    const repaired = readFileSync(join(dir, "b.jsonl"), "utf8")
    assert.ok(repaired.endsWith("\n"))
    assert.deepEqual(repaired.trimEnd().split("\n").length, 2)
    // 修好之后继续追加，序号仍连续
    persistence.append(recordId("b"), [event(2)])
    assert.deepEqual(persistence.load(recordId("b"))?.map(item => item.seq), [0, 1, 2])
  })
})

test("中间行损坏：明确报错，不静默丢", () => {
  withDir(dir => {
    const persistence = new JsonlRecordPersistence(dir)
    persistence.append(recordId("c"), [event(0), event(1), event(2)])
    const file = join(dir, "c.jsonl")
    const lines = readFileSync(file, "utf8").split("\n")
    lines[1] = "not json"
    writeFileSync(file, lines.join("\n"))
    assert.throws(() => persistence.load(recordId("c")), /不是合法 JSON/)
  })
})

test("重写：按给定事件原子替换，后续追加从新长度继续", () => {
  withDir(dir => {
    const persistence = new JsonlRecordPersistence(dir)
    persistence.append(recordId("d"), [event(0), event(1), event(2)])
    persistence.rewrite(recordId("d"), [event(0), event(1)])
    const sizeBefore = statSync(join(dir, "d.jsonl")).size
    assert.deepEqual(persistence.load(recordId("d"))?.map(item => item.seq), [0, 1])
    persistence.append(recordId("d"), [event(2)])
    assert.ok(statSync(join(dir, "d.jsonl")).size > sizeBefore)
    assert.deepEqual(persistence.load(recordId("d"))?.map(item => item.seq), [0, 1, 2])
  })
})
