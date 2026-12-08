# @new-harness/tui

[English](README.md) | 中文

## Summary

`new-harness tui` 是全屏终端入口：alternate screen、raw mode 按键、流式正文、
每次工具调用一张卡片，输入行上方的 `y/N` 审批行，以及状态行里的步数进度
（step 计数）。组装仍然是
`@new-harness/base` 的 `createHarness`，这个 app 只负责屏幕。为了不依赖真实
终端就能测试，它拆成四层：

| 文件 | 职责 | 依赖 |
|---|---|---|
| `src/app.ts` | `initialState()` 与纯函数 `reduce(state, action)`；`/cap` 文本解析；副作用以 `TuiEffect` 返回 | 无（纯） |
| `src/render.ts` | `renderFrame(state, { cols, rows })`，纯函数，产出正好 `rows` 行 | 状态类型 |
| `src/terminal.ts` | `Terminal` 接口、`RealTerminal`（raw mode、alternate screen、按键解析）、测试用 `FakeTerminal` | `node:process` |
| `src/capability.ts` | 同进程打开 capability host、接入本壳，把 `preview`/`keep`/`cancel`/`settled` 翻成 host 调用与文本 | `@new-harness/capability-runtime` |
| `src/main.ts` | 选项解析、profile/settings 优先级、组装 harness、事件绑定、审批 gate、能力命令执行、退出路径 | 以上全部 |

CLI（`@new-harness/cli`）仍然是管道/REPL 入口；没有真实终端时 TUI 直接报错退出，
不会等一个永远不来的按键。

## Usage

```sh
npm run tui
npm run tui -- --resume
npm run tui -- --session my-session
npm run tui -- --cwd ./project --home ./.harness
npm run tui -- --profile coder --yes
```

第一次真实对话前设置 `DEEPSEEK_API_KEY`。会话和 `npm run chat` 一样写到
`<home>/sessions/<id>.jsonl`。`--home` 是 *base* home：`default` profile 直接用它，
其它 profile 的会话、设置与插件数据落在 `<home>/profiles/<name>`。

stdin 或 stdout 不是 TTY（CI、管道、重定向）时，进程打印
`new-harness-tui: requires an interactive terminal …` 并以退出码 2 结束——不会
挂在那里等按键。脚本化输入请用 `npm run chat` 或 `rpc` 入口。

## Keys

| 按键 | 行为 |
|---|---|
| `Enter` | 发送输入行 |
| `Backspace` | 删一个字符 |
| `Esc` | 清空输入行 |
| `PgUp` / `PgDn` | 对话区滚动 10 行；上滚暂停贴底跟随，滚回底部恢复 |
| `↑` / `↓` | 滚动 1 行 |
| `Ctrl-C` | 取消当前一轮；空闲时（或第二次按）退出 |
| `q` | 输入行为空且没有轮次在跑时退出 |
| `y` / `n` / `Enter` | 应答审批（`Enter` 视为拒绝） |

审批在轮次被阻塞时显示为输入行上方的 `approve? <command>  [y/N]`。并发工具各自
需要审批时按到达顺序排队，一次只显示一个；应答后下一个接手。`--yes` 对所有
审批直接放行、不显示这一行。`Ctrl-C` 会先把未决审批全部拒掉再取消轮次，用户
喊停后工具不会继续等应答。`--yes` 只作用于 shell 审批，不会把能力 preview
变成 active。

## Capability commands

TUI 和 Web 壳消费同一套 capability host 事实。host 在本进程里创建，壳用
`tui:<pid>` 作为 holder 接入；preview 租约、到期、结算与历史都是 host 状态，
屏幕只显示 host 的答案。header 下面常驻一行
`active N · preview N (expires HH:MM) · settled N`；状态在启动时和每条命令后
重新读取，壳不自己倒计时。

在输入行输入 `/cap` 命令（它是壳命令，不会变成给模型的对话消息）：

| 命令 | host 调用 |
|---|---|
| `/cap` 或 `/cap list` | 能力目录 + active + 活着的 preview + 结算计数 + 已接入的壳 |
| `/cap preview <capabilityId>` | 为本会话 `conversation:<sessionId>` 发起 preview |
| `/cap keep [activationId]` | `keep`，`actor: user, origin: explicit`；省略 id 时用本会话唯一一条 preview |
| `/cap cancel [activationId]` | `cancel`，`actor: user` |
| `/cap settled` | 结算结果，最新在前：`expired`、`cancelled`、`detached`、`kept` |
| `/cap help` | 命令列表 |

失败保留 host 错误码（`keep-not-preview: …`、`unknown-capability: …`），以
`[cap]` 行显示，不会变成成功，也不会退出界面。启动时 host 结算上一个进程留下
的 preview（`host-restart`），结果在首帧前打印成 `startup:` 行；退出时壳先
detach（自己的 preview 结算为 `holder-detached`），再关闭 host。

## Options

| 选项 | 含义 |
|---|---|
| `--home <dir>` | base harness home，默认 `.harness`；非默认 profile 的数据在 `<home>/profiles/<name>` |
| `--cwd <dir>` | 工具的工作目录 |
| `--profile <name>` | 能力 profile，来自 `<home>/profiles/<name>/profile.json`，默认 `default` |
| `--session <id>` | 打开或创建该会话 |
| `--mode <id>` | 新会话的 Agent 模式 id：内置 `chat` / `react` / `plan-execute` 或 `<home>/modes/<id>.md`；省略时先用 `modes use` 记下的缺省，最后回落到内置 `react` |
| `--resume` | 恢复最近更新的会话 |
| `--yes` | 自动放行 shell 审批（不提示） |
| `--help`, `-h` | 打印用法并退出 0 |

优先级与 CLI chat 一致：显式 flag（`--cwd`）> `<home>/settings.json` > profile 行 >
`createHarness` 缺省。

## Understand

所有输入——按键、流式增量、record 事件、尺寸变化——都变成 `TuiAction`。
`reduce()` 返回新状态和可选的 effect（`send`、`cancel`、`exit`、`approval`、
`capability`），由 `main.ts` 执行。`/cap …` 回车由 `parseCapabilityInput()`
解析，不交给模型；对应的 effect 是一条能力命令，`capability.ts` 用一次 host
调用加一份新的 host 快照回答。`record/append` 事件会被翻译：`step/start` 变成
`{ type: 'step-start', index }`，`assistant/message` 变成一条
`message`，`tool/result` 更新对应卡片。`renderFrame()` 再把状态变成一帧：
header（session / provider+model / mode id）、可选的常驻能力行、分隔线、对话区、
审批行、输入行、footer。每行补齐到 `cols`，整帧正好 `rows` 行，所以整帧覆盖写就能擦掉上一帧；
alternate screen 与光标定位留在 `RealTerminal` 里。

header 显示会话的 Agent 模式 id（`mode react`，取自 harness）；footer 的状态行带步数进度：`step N`，由最近一条 `step/start` 的 1-based `index`
拼成。事件一到就更新，一轮结束后保留最后的值，所以空闲界面仍能看出这轮停在哪。
发送新消息会清掉上一轮进度；步号是 loop 声明的每轮序号，下一轮从 1 重新开始。

对话区条目按发生顺序放在同一个 `entries` 数组里：`user`、`assistant`（录制消息到达
前是流式）、`tool`（每个 `callId` 一张卡，由 `tool/result` 更新，结果最多 6 行再加
`… (+N lines)`）、`error`、`notice`（组装诊断）与 `capability`（能力命令的
`[cap]` 输出）。

## Known Limitations

- Windows：raw mode 需要真实控制台（Windows Terminal，或开启 VT 处理的 conhost）。
  `stdin.setRawMode` 缺失或任一流不是 TTY 时，`RealTerminal.enter()` 抛出明确错误，
  入口以退出码 1 结束，而不是画出一屏坏界面。不支持 ANSI 的旧控制台可能把转义序列
  原样显示出来。
- 不注册 `ask_user`：入口不传 `ask`，因此该工具不挂载，模型无法发起结构化提问。
- 不渲染 markdown、没有语法高亮、图片与鼠标；ANSI 只有加粗/变暗/前景色，且按段套用：
  标签与前缀变暗，工具名与品牌加粗，状态用一个小色板（绿 ready/ok、黄
  working/running/approve、红 error、青输入行与 mode），不用背景色块。
- 宽度按码点数计算而不是显示单元，CJK 双宽字符会比终端边缘更早折行。窄终端下
  footer 先保进度段、再保按键提示，所以被截断的是提示；帧本身仍然正好
  `cols × rows`。
- 进度依赖 `step/start`：`step N` 是该事件里的每轮序号（下一轮从 1 重新开始，不是会话累计总数）。
- 能力没有计时器：TUI 只在状态变化时重绘，所以快到期的 preview 一直显示绝对
  时间 `expires HH:MM`（不显示倒计时），`expired` 结算要等下一次能力命令或下一次
  启动才可见，空闲屏幕不会自己改口。
- TUI 与 Web 壳共用同一个 profile 数据根，所以保留后的 activation 在两个壳里是
  同一条记录。每个进程有自己的 host 实例：一个进程里的 live preview 会被另一个
  进程启动时的 `host-restart` 结算；运行中的 Web host 不会重新读取另一个进程写入
  的记录（activation store 的契约是单写者）。
- 每次变化都整帧重绘，没有 diff 或节流。
- 没有回滚缓冲区：退出后终端恢复，对话区内容消失（会话 JSONL 里仍有内容）。
- `q` 只在输入行为空时退出；要以 `q` 开头的消息，先输入一个空格（发送时会被 trim）。
- 没有接 web 搜索后端（不读 `TAVILY_API_KEY` / `SEARXNG_URL`），也没有
  `--read-only-tools` / `--sandbox` / `--telemetry`。

## Dev Note

`tests/render.spec.ts` 覆盖布局、折行、工具卡截断、审批行与 footer 的进度段
（含窄终端）；`tests/app.spec.ts` 覆盖输入编辑、发送、滚动、审批应答、
`step/start` 进度与错误；`tests/terminal.spec.ts` 覆盖按键解析、非 TTY 下
`enter()` 的报错以及 `write()` 的 CRLF/CSI 处理；`tests/main.spec.ts` 覆盖选项
解析、非 TTY 提示与 settings/profile 路由优先级；`tests/tui.spec.ts` 用脚本化 LLM
provider 与 `FakeTerminal` 驱动真实组装，断言流式正文、工具卡、审批往返（含并发
请求排队）、一次运行中 step 进度随真实 `step/start` 推进且
结束后留在屏幕上、dispose 恰好一次与终端恢复一次。没有任何测试需要 TTY 或网络。
