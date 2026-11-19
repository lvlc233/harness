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

## 存储

Run 只写不读：它依赖 `RunJournal`，每条状态在发布前写入。

读取归将来的 RunStore：恢复、回查、续接都要读回历史，走 `RunHistory`。

分片、批量合并、写前加锁都在实现方；合并可以跨运行，但不能推迟到发布之后。
