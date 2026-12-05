# @new-harness/tui

[English](README.md) | 中文

## Summary

`new-harness tui` 是全屏终端入口：alternate screen、raw mode 按键、流式正文、
每次工具调用一张卡片，输入行上方的 `y/N` 审批行，以及状态行里的构成进度
（模式、节点、step 计数）。组装仍然是
`@new-harness/base` 的 `createHarness`，这个 app 只负责屏幕。为了不依赖真实
终端就能测试，它拆成三层：

| 文件 | 职责 | 依赖 |
|---|---|---|
| `src/app.ts` | `initialState()` 与纯函数 `reduce(state, action)`；副作用以 `TuiEffect` 返回 | 无（纯） |
| `src/render.ts` | `renderFrame(state, { cols, rows })`，纯函数，产出正好 `rows` 行 | 状态类型 |
| `src/terminal.ts` | `Terminal` 接口、`RealTerminal`（raw mode、alternate screen、按键解析）、测试用 `FakeTerminal` | `node:process` |
| `src/main.ts` | 选项解析、profile/settings 优先级、组装 harness、事件绑定、审批 gate、退出路径 | 以上全部 |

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
其它 profile 的会话、设置、preset 与插件数据落在 `<home>/profiles/<name>`。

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
喊停后工具不会继续等应答。

## Options

| 选项 | 含义 |
|---|---|
| `--home <dir>` | base harness home，默认 `.harness`；非默认 profile 的数据在 `<home>/profiles/<name>` |
| `--cwd <dir>` | 工具的工作目录 |
| `--profile <name>` | 能力 profile，来自 `<home>/profiles/<name>/profile.json`，默认 `default` |
| `--session <id>` | 打开或创建该会话 |
| `--resume` | 恢复最近更新的会话 |
| `--yes` | 自动放行 shell 审批（不提示） |
| `--help`, `-h` | 打印用法并退出 0 |

优先级与 CLI chat 一致：显式 flag（`--cwd`）> `<home>/settings.json` > profile 行 >
`createHarness` 缺省；显式 preset 在场时 profile 的 `route` 行让位给 preset 自带的模型。

## Understand

所有输入——按键、流式增量、record 事件、尺寸变化——都变成 `TuiAction`。
`reduce()` 返回新状态和可选的 effect（`send`、`cancel`、`exit`、`approval`），
由 `main.ts` 执行。`record/append` 事件会被翻译：`step/start` 变成
`{ type: 'step-start', index, phase, node }`，`assistant/message` 变成一条
`message`，`tool/result` 更新对应卡片。`renderFrame()` 再把状态变成一帧：
header（session / provider+model / mode）、分隔线、对话区、审批行、输入行、
footer。每行补齐到 `cols`，整帧正好 `rows` 行，所以整帧覆盖写就能擦掉上一帧；
alternate screen 与光标定位留在 `RealTerminal` 里。

footer 的状态行带构成进度：`模式 · 节点(phase) · step N`，由最近一条
`step/start` 的 `node`、`phase` 与它的 1-based `index` 拼成。事件一到就更新，
一轮结束后保留最后的值，所以空闲界面仍能看出这轮停在哪。从没写过这些字段的会话
不显示节点段；`step/start` 没带 `node` 时只显示 `模式 · step N`——界面不编节点。
发送新消息会清掉上一轮进度，避免新一轮在首个 `step/start` 前短暂显示过期节点；
步号是 loop 声明的每轮序号，下一轮从 1 重新开始。

对话区条目按发生顺序放在同一个 `entries` 数组里：`user`、`assistant`（录制消息到达
前是流式）、`tool`（每个 `callId` 一张卡，由 `tool/result` 更新，结果最多 6 行再加
`… (+N lines)`）、`error` 与 `notice`（组装诊断）。

## Known Limitations

- Windows：raw mode 需要真实控制台（Windows Terminal，或开启 VT 处理的 conhost）。
  `stdin.setRawMode` 缺失或任一流不是 TTY 时，`RealTerminal.enter()` 抛出明确错误，
  入口以退出码 1 结束，而不是画出一屏坏界面。不支持 ANSI 的旧控制台可能把转义序列
  原样显示出来。
- 不注册 `ask_user`：入口不传 `ask`，因此该工具不挂载，模型无法发起结构化提问。
- 不渲染 markdown、没有语法高亮、图片与鼠标；ANSI 只有整行的加粗/变暗/颜色。
- 宽度按码点数计算而不是显示单元，CJK 双宽字符会比终端边缘更早折行。窄终端下
  footer 先保进度段、再保按键提示，所以被截断的是提示；帧本身仍然正好
  `cols × rows`。
- 进度依赖 `step/start`：只有写入 `phase`/`node` 的构建才会显示节点，`step N` 是
  该事件里的每轮序号（下一轮从 1 重新开始，不是会话累计总数）。
- 每次变化都整帧重绘，没有 diff 或节流。
- 没有回滚缓冲区：退出后终端恢复，对话区内容消失（会话 JSONL 里仍有内容）。
- `q` 只在输入行为空时退出；要以 `q` 开头的消息，先输入一个空格（发送时会被 trim）。
- 没有接 web 搜索后端（不读 `TAVILY_API_KEY` / `SEARXNG_URL`），也没有
  `--read-only-tools` / `--sandbox` / `--telemetry`。

## Dev Note

`tests/render.spec.ts` 覆盖布局、折行、工具卡截断、审批行与 footer 的进度段
（含无节点与窄终端）；`tests/app.spec.ts` 覆盖输入编辑、发送、滚动、审批应答、
`step/start` 进度与错误；`tests/terminal.spec.ts` 覆盖按键解析、非 TTY 下
`enter()` 的报错以及 `write()` 的 CRLF/CSI 处理；`tests/main.spec.ts` 覆盖选项
解析、非 TTY 提示与 settings/profile 路由优先级；`tests/tui.spec.ts` 用脚本化 LLM
provider 与 `FakeTerminal` 驱动真实组装，断言流式正文、工具卡、审批往返（含并发
请求排队）、一次 `plan-execute` 运行中节点/step 进度随真实 `step/start` 推进且
结束后留在屏幕上、dispose 恰好一次与终端恢复一次。没有任何测试需要 TTY 或网络。
