import assert from "node:assert/strict"
import test from "node:test"
import { MemoryRecordPersistence, Record } from "../src/record/index.ts"
import { recordId } from "../src/ids/index.ts"

type Events = {
  "test/note": { readonly text: string }
  "test/empty": { readonly [key: string]: never }
}

test("记录：追加按序号增长，读区间不越界", () => {
  const log = new Record<Events>(recordId("r1"))
  assert.equal(log.seq, 0)
  const first = log.append("test/note", { text: "a" })
  const second = log.append("test/note", { text: "b" })
  assert.equal(first.seq, 0)
  assert.equal(second.seq, 1)
  assert.equal(log.seq, 2)
  assert.deepEqual(log.read(1, 2).map(event => event.type), ["test/note"])
  assert.equal((log.at(1)?.data as { text: string }).text, "b")
  assert.throws(() => log.copyPrefix(3), RangeError)
})

test("记录：事件数据只接受无损 JSON，并深冻结", () => {
  const log = new Record<{ [type: string]: unknown }>(recordId("r2"))
  const data = { nested: { text: "x" } }
  const event = log.append("any", data)
  assert.ok(Object.isFrozen(event.data))
  assert.notEqual((event.data as typeof data).nested, data.nested)
  assert.throws(() => log.append("any", { big: 1n }), TypeError)
  assert.throws(() => log.append("any", { when: new Date() }), TypeError)
  const cyclic: { [key: string]: unknown } = {}
  cyclic.self = cyclic
  assert.throws(() => log.append("any", { cyclic }), TypeError)
  assert.throws(() => log.append("any", { n: Number.NaN }), TypeError)
})

test("记录：换一条记录按同一个 id 读回（内存介质）", async () => {
  const persistence = new MemoryRecordPersistence()
  const id = recordId("r3")
  const first = new Record<Events>(id, persistence)
  first.append("test/note", { text: "一" })
  first.append("test/note", { text: "二" })
  await first.flush()

  const second = new Record<Events>(id, persistence)
  assert.equal(second.seq, 2)
  assert.deepEqual(
    second.snapshot().map(event => (event.data as { text: string }).text),
    ["一", "二"],
  )
})

test("记录：装入的事件序号必须连续", () => {
  const log = new Record<Events>(recordId("r4"))
  const other = new Record<Events>(recordId("r5"))
  other.append("test/note", { text: "a" })
  other.append("test/note", { text: "b" })
  log.load(other.copyPrefix(2))
  assert.equal(log.seq, 2)
  // 只装第二条：序号从 1 开始，与空记录期望的 0 不连续
  const target = new Record<Events>(recordId("r6"))
  assert.throws(() => target.load([other.snapshot()[1]!]), /序号不连续/)
})
