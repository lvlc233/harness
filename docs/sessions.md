# 会话

会话是核心运行时的持久实体，运行属于会话。会话标题、固定与归档（软删除）由服务写盘，刷新页面或重启服务后仍是同一份事实；Web 只读取和发起操作，不保存第二份会话事实。

## 存储

存储根目录下的 `sessions.json`（源码仓库为 `.local/native-harness/sessions.json`）是会话索引；服务启动时把存储根显式交给运行管理器，索引始终落在存储根，不随运行目录移动：

```json
{ "schemaVersion": 1, "sessions": [
  { "id": "uuid", "workspaceId": "my-project", "title": "标题", "createdAt": 1, "updatedAt": 1,
    "archived": false, "archivedAt": 2, "pinned": false }
] }
```

索引与运行记录一样以原子写落盘；会话创建、重命名、固定、归档、恢复与运行的建/续接在同一文件锁内串行，避免删除与创建竞态。归档只改变索引，运行记录继续保留供审计；`?purge=1` 才删除链上运行记录与索引项。运行记录新增可选 `sessionId`，校验为 36 位 UUID。

运行创建、归档导入和彻底删除涉及多个文件，先将目标运行、待删除运行 ID 与完整会话索引写入 `sessions.json.transaction`，再应用文件变更并移除事务记录。服务启动先完成遗留的元数据事务，再加载运行与会话。事务恢复仅应用记录中的文件变更。启动加载会把遗留的活跃运行标记为中断，后续执行需要用户明确发起。事务写入失败会停止活跃运行并拒绝新任务；未完成准入的运行从当前内存移除，事务记录保留供重启恢复。

同一运行尚未开始写盘的保存请求合并到最新完整快照。写入开始后产生的变更进入下一批，各批等待者在对应快照落盘后才收到事件。运行结束也经过保存队列，保留最终状态与 `done`。启动时只重写发生中断、记录版本更新或会话迁移的运行。运行记录仍以完整 JSON 快照保存，长期历史仍会增加单次写入量和启动内存需求。

会话创建、重命名、固定、归档和恢复先构造新索引，成功落盘后才替换内存视图。保存失败时读取仍显示最后已提交状态。

## 迁移

旧运行记录没有 `sessionId`。启动加载时按 `resumedFrom` 链向上找根（不跨工作区），把链根运行 ID 作为会话 ID，为链上每条运行回填 `sessionId` 并写回；为新会话取链上最后一个有标题的运行的标题，否则取根运行 prompt 的前 40 字。迁移不改动已有 prompt、transcript 与事件。`sessions.json` 不存在的旧存储会因此自动出现会话；已有会话索引不被迁移覆盖。

## 归属规则

- 新建运行没有 `sessionId` 且不是续接时，同时开一个新会话，会话 ID 等于该运行 ID。
- `resume` 继承原运行的会话；`retry` 回到原会话；`compact` 与目标轮次沿 `resumedFrom` 继承会话。
- `fork` 开新会话（默认标题 `分叉：<原会话标题>`，可由请求 `title` 指定），新运行仍保留 `resumedFrom` 与 `forkMessageIndex`。
- 显式 `sessionId` 必须存在、属于同一 `workspaceId` 且未归档，否则拒绝。
- 普通 `POST /runs` 向已有 `sessionId` 追加消息时，自动以该会话最新运行为来源，继承 transcript、模型路由和未显式覆盖的模式、输出 schema 与推理强度，记录 `resumedFrom`。来源需符合续接条件，工作目录必须一致。显式续接与分叉使用各自选定的来源历史。
- 同一个 `sessionId` 同时最多有一个排队、运行中或等待响应的运行，使用不同 `boxId` 也受此约束。模型请求使用持久化的会话 ID；委派运行建立各自的会话，保留父子运行关系。
- 预建的会话在第一条运行加入时，若标题仍是默认「新会话」且尚无运行，标题取该运行 prompt 的前 40 字。

## 接口

以下接口在 `GET /status` 同一 Host/Origin 与 JSON 约定下提供，错误沿用 `400 {"error": "..."}`。

- `GET /sessions?workspaceId=&includeArchived=0|1`：会话摘要数组，按固定优先、`updatedAt` 倒序。每项含 `id, workspaceId, title, createdAt, updatedAt, archived, archivedAt?, pinned, runCount, latestRunId, active`。`includeArchived=1` 才包含已删除会话。
- `POST /sessions {workspaceId, title?}` → `201`：不依赖运行即可先建会话；标题默认「新会话」。返回会话详情。
- `GET /sessions/:id` → 会话详情：摘要字段加 `runIds`（该会话的运行，按创建顺序）。已归档会话仍可读取。
- `PATCH /sessions/:id {title?, pinned?}`：重命名与固定，一次写入；标题 1–200 字；至少给出一个字段；归档会话拒绝。
- `DELETE /sessions/:id`：默认软删除（`archived=true`、记录 `archivedAt`），列表不再出现，运行保留；会话有排队/运行中/等待中的运行时拒绝。`?purge=1` 彻底删除链上运行记录与索引。
- `POST /sessions/:id/restore`：取消归档，返回详情。
- `GET /runs?sessionId=`：按会话过滤运行；`GET /runs` 与 `GET /runs/:id` 的项含 `sessionId`。
- `POST /runs` 接受可选 `sessionId`；`POST /runs/:id/fork` 接受可选 `title`。

已归档会话拒绝一切写操作：向它投递运行、`resume`、`fork`、`respond`、`steer`、`PATCH` 都返回可读错误「会话已删除，请先恢复会话再继续。」（删除时提示先停止活跃运行）。恢复后这些操作重新可用。

## 不变量

会话标题与归档状态只由服务写盘；会话的 `updatedAt` 在运行创建、重命名、固定、归档与恢复时更新。会话列表不重建运行链：迁移只在启动时回填缺失的 `sessionId`。

首轮在保存上下文前失败时，同一会话仍可接收明确的新任务或重试。自动追加与显式续接共享历史构造逻辑，继承尚未交付的补充指令，并在模型切换时记录宿主提示。历史工具调用保留为上下文，续接不会重放调用。
