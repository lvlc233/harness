# 命令行协议

先在 Harness 仓库根目录执行 npm start，另一个终端使用 npm run harness -- <command>。

- run "指令"：创建并跟随运行；run - 从 stdin 读取 UTF-8。
- list：列运行，可用 --workspace 限定。
- show <id>：输出完整 JSON，包括原始 transcript。
- events <id>：读取事件直至运行终态。
- cancel <id>：停止指定运行。
- respond <id> --request <request-id> --decision allow-once|deny：明确响应审批。
- respond <id> --request <request-id> --answers <JSON>：提交问题回答。
- retry <id>：以原输入新建运行，会重新执行，使用前核对已有操作。
- steer <id> --prompt "补充指令"：在已开始的运行中排队新指令，不冒充审批；下一次推理前生效。
- resume <id> --prompt "后续指令"：从已保存 transcript 续接，保留原记录，不重放历史工具调用。

run 支持 --workspace、--box、--permission ask|workspace|full。通用 --url 仅接受本机 HTTP origin；--format text|json|ndjson 控制正文、最终原始结果或实时事件。运行 ID 另写 stderr，便于其他终端审批与取消。缺省不会自动批准请求。

退出码：0 成功，1 任务或连接失败，2 参数错误，130 用户中断或停止。事件流意外断开不会把仍在运行的任务视为成功。当前尚未实现自动重连；可通过 show/events 重新连接原 ID。

这里只提供 CLI 接口，不宣称已具备交互 TUI、独立二进制安装或自更新。
