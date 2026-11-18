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

运行创建、归档导入和彻底删除涉及多个文件。准入先保存新增消息对象并校验整批运行文件的配额，再将完整目标运行、待删除运行 ID 与完整会话索引写入 `sessions.json.transaction`，随后应用文件变更并移除事务记录。服务启动先完成遗留的元数据事务，再加载运行与会话。已经提交的事务会完成恢复，即使重启时配额已降低。启动加载会把遗留的活跃运行标记为中断，后续执行需要用户明确发起。事务写入失败会停止活跃运行并拒绝新任务。未完成准入的运行从当前内存移除，已发布的事务记录保留供重启恢复。

消息以不可变内容对象保存到运行目录的 `messages/<内容引用>.json`。运行 JSON 保存有序的 `transcriptRefs`，跨轮继承相同消息时复用对象。相同消息 ID 的内容发生变化时保存新对象，已有运行继续引用原版本。加载运行后还原完整 transcript，运行导出同样包含完整消息。已有内嵌 transcript 的记录继续可读取，下一次保存时转成对象引用。

同一运行尚未开始写盘的保存请求合并到最新完整快照。写入开始后产生的变更进入下一批，各批等待者在对应快照落盘后才收到事件。运行结束也经过保存队列，保留最终状态与 `done`。启动时只重写发生中断、记录版本更新或会话迁移的运行。运行事件与消息引用仍以完整 JSON 快照保存，启动时还原历史仍需对应的内存。

`runStorageLimits.maxRecordBytes` 限制还原后的完整运行大小，读取消息对象时也累计检查字节量。`maxTotalBytes` 计入运行文件和消息对象的实际字节量。彻底删除会话后扫描剩余运行引用并回收无引用对象，同时保留正在发布的消息。若其它运行文件损坏而无法确定引用，则保留对象供修复后再次清理。写盘失败产生的未引用对象可在后续清理时回收。

会话创建、重命名、固定、归档和恢复先构造新索引，成功落盘后才替换内存视图。保存失败时读取仍显示最后已提交状态。

## 迁移

旧运行记录没有 `sessionId`。启动加载时按 `resumedFrom` 链向上找根（不跨工作区），把链根运行 ID 作为会话 ID，为链上每条运行回填 `sessionId` 并写回；为新会话取链上最后一个有标题的运行的标题，否则取根运行 prompt 的前 40 字。迁移不改动已有 prompt、transcript 与事件。`sessions.json` 不存在的旧存储会因此自动出现会话；已有会话索引不被迁移覆盖。

## 归属规则

- 新建运行没有 `sessionId` 且不是续接时，同时开一个新会话，会话 ID 等于该运行 ID。
- `resume` 续接当前头时继承原会话，续接历史轮时建立关联新会话；`retry` 使用所选轮输入前历史建立关联新会话；`compact` 与目标轮次沿 `resumedFrom` 继承会话。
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

`POST /runs` 可提供 `clientRequestId`，值为 1–200 字符且不能全为空白。在同一工作区中，相同 ID 的首次准入获胜，重复请求返回原运行 ID，重启后仍可重取。重复请求必须保留原始 `sessionId`（包括省略）与 `boxId`；其余载荷和预期历史头沿用首次请求。彻底删除对应运行后，此 ID 可再次使用。

向显式 `sessionId` 追加时，可同时提供 `expectedHeadRunId`。UUID 表示调用方预期的历史头，`null` 表示预期空会话；准入时不匹配则拒绝。省略该字段时沿用服务端当前头。已经准入的 `clientRequestId` 重试先返回原运行，不再检查历史头是否变化。

已归档会话拒绝一切写操作：向它投递运行、`resume`、`fork`、`respond`、`steer`、`PATCH` 都返回可读错误「会话已删除，请先恢复会话再继续。」（删除时提示先停止活跃运行）。恢复后这些操作重新可用。

## 不变量

会话标题与归档状态只由服务写盘；会话的 `updatedAt` 在运行创建、重命名、固定、归档与恢复时更新。会话列表不重建运行链：迁移只在启动时回填缺失的 `sessionId`。

首轮在保存上下文前失败时，同一会话仍可接收明确的新任务或重试。自动追加与显式续接共享历史构造逻辑，继承尚未交付的补充指令，并在模型切换时记录宿主提示。历史工具调用保留为上下文，续接不会重放调用。

## 消息与历史头

`POST /runs/:id/resume`、`fork`、`retry` 和 `compact` 接受可选 `clientRequestId`（1–200 字符的非空字符串）。请求身份在工作区内唯一，并持久化绑定操作类型与来源运行。相同操作、来源和键重试时返回首次准入的运行 ID，忽略后续载荷变化，运行已结束或服务重启后同样有效；同时提交也只准入一次。相同键用于其它操作、来源运行或普通 `POST /runs` 时拒绝。归档或存储损坏的会话仍遵循原有写入限制。运行归档导入会移除请求身份，彻底删除运行后该身份随记录移除。`retry` 与 `compact` 继续接受无请求体的旧调用，新增请求可发送 JSON `{ "clientRequestId": "调用方生成的稳定键" }`。调用方应为一次操作生成一个键，在响应丢失后的重试中沿用它。

会话持久化 headRunId，普通追加从该运行继承历史。成功准入运行时，在元数据事务内更新历史头。旧索引在启动时为已有运行回填历史头。续接历史轮会创建带 parentSessionId 的新会话，当前头续接留在原会话。重试创建关联新会话，使用所选运行输入前的历史和原始任务，原运行与执行证据保留。

手动压缩只接受当前历史头。对历史运行调用 `compact` 会被拒绝，调用方可先分叉或续接为独立会话，再压缩该会话的当前头。

消息具有稳定 messageId、createdAt 与 sourceRunId。分叉支持 messageId，旧 messageIndex 参数继续可用；分叉会话记录 parentSessionId 和 forkMessageId。

GET /sessions/:id/messages?limit=50&after=messageId 返回当前头的消息投影，含 data、next 和 headRunId，limit 为 1–200。GET /sessions/:id/messages/:messageId 读取当前路径的一条消息。读取可包含系统上下文及工具结果，调用方按展示需要过滤。

运行 manifest 保存 transcriptMessageIds 与消息引用。新格式启动只加载运行元数据、事件和消息索引。会话列表与消息分页读取无需还原完整 transcript，单条读取只打开目标消息对象。显式读取完整运行、搜索历史或续接时按需还原并校验消息。旧格式在保存时迁移，读取过的完整历史在当前服务进程内缓存。

GET /sessions/:id/events?after=cursor&limit=200 返回 data、next、headRunId。每条记录包含 cursor、runId、seq、time 和 event。cursor 是跨轮恢复位置，原样传回。准入运行持久化 sessionOrder，seq=0 表示该运行已经准入，后续记录沿用运行内的落盘事件序号。follow=1 以 NDJSON 持续观察后续运行，单轮 done 不关闭会话观察连接。客户端断线后从最后已处理 cursor 继续。彻底删除会话会使旧游标失效。

模型生成通过 message 事件报告 started、completed、failed 或 cancelled，并携带 attemptId/messageId。text 和 reasoning 的 deltaIndex 在一次生成内递增，最终消息使用相同 messageId。完成事件的 text 是该消息的完整文本，客户端以它替换已收集文本。服务重启将尚未结算的生成标记 cancelled，保留已写入的增量供核对。

当前系统上下文从已保存的计划、近期文件与输出引用、历史任务记录和本轮任务状态重建。历史任务缺少完成事实时标记 unknown，续接不会重新启动它。待交付补充指令沿原有历史构造规则继承。文件恢复接口返回 scope，说明只恢复所选文件检查点；续接预览说明只延续对话，两者都不恢复进程。

生成的 assistant 消息保存 generation（端点身份摘要、协议与模型）和 stopReason。上游报告实际模型时优先保存该名称，否则使用请求模型。Responses 使用 store:false 并请求 reasoning.encrypted_content，完成响应的原始顺序保存在 responsesReplay；只有同端点身份、同请求模型的 Responses 续接才回放这些数据。跨模型或协议使用通用文本与工具投影，摘要输入排除 opaque 回放数据。旧记录没有这些字段时继续可读取。
