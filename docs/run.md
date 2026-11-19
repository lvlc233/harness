# Run

## 状态

- `created`：已建立，还没开始执行。
- `running`：执行中。
- `waiting`：停在一个外部请求上，等响应；请求带 id。
- `cancelling`：取消请求已记录，执行还没确认停下。
- `cancelled`：取消生效。
- `completed`：执行给出输出。
- `failed`：执行抛错，或以没人等的请求退出。

## 规则

- 取消是请求——记录的是 cancelling，不是 cancelled。
- 结局由执行结果决定，调用方无法伪造 completed。
- 状态只能经由 transition 前进，每条先写入再对外可见。
- 迁移按 `contract/run.ts` 的 RUN_TRANSITIONS 校验，表外一律拒绝。
- 状态变化排队写入，序号在队列里分配，并发调用不会撞号。
- 同一时刻只有一个等待；再打开会被拒绝。
- 判断与写入在同一个队列里：取消或响应撞上终局时返回 false，不抛错。

## 迁移

```
created    → running, cancelled
running    → waiting, cancelling, completed, failed
waiting    → running, cancelling, completed, failed
cancelling → cancelled
终局       → 无
```

`waiting` 能直接到终局，是因为执行方可能不等响应就退出：Run 关闭那个请求，把执行判为未完成。

## 存储

Run 只写不读：它依赖 `RunJournal`，每条状态在发布前写入。

读取归 `RunStore`：回查走 `RunHistory`，Run 自己不需要。

分片、批量合并、写前加锁都在实现方；合并可以跨运行，但不能推迟到发布之后。

## 队列

`RunStore.create` 立即写入 created，再排队；`maxConcurrent` 决定同时跑几路，默认 1。

排队中的运行可以直接取消，取消后不会再被执行。执行函数随创建一起绑定，之后不换。
