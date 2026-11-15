# 机器状态

`GET /api/harness/status` 与 `node bin/harness.mjs status --format json` 返回 schemaVersion 1 的状态对象：provider、model、startedAt、accepting、closing、storageHealthy、各运行状态计数、activeProcesses 和能力标记。此接口经过现有本机 Host/Origin 检查，不返回密钥、运行正文或存储路径。

accepting 表示调度器未关闭且未出现落盘失败，不保证模型服务可达或队列仍有空位；storageHealthy 表示本进程尚未观察到持久化失败，不是磁盘自检。activeProcesses 为持有运行实例的数量，包含等待审批的实例。osSandbox 表示是否启用 OS 沙箱。

`version --format json` 返回带 schemaVersion 的版本对象。text 版本输出继续保留纯版本号。status 是只读操作，不启动任务、不请求模型、不自动取消任何运行。
