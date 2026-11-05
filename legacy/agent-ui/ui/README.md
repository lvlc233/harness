# 对话空间 UI

独立运行并可嵌入的 React + TypeScript 非线性对话前端。现有输入器、消息与工具活动、侧栏部分复用已还原的 Codex 组件；2026-10-30起以独立产品为目标，根据 Codex、dsh 的元素与机制研究形成自有设计；视觉身份、布局与状态由产品自己的约定维护。没有运行时安装包 bundle 或注入代码依赖。研究见 [`docs/interface-study.md`](../docs/interface-study.md)。

组件清单和改动依据见 [`src/codex/SOURCES.md`](src/codex/SOURCES.md) 与 [`SIDEBAR-SOURCES.md`](src/codex/SIDEBAR-SOURCES.md)。本实现沿用这些资料的个人互操作研究使用范围，没有公开分发还原源码。

## 自建 Harness 启动

先执行 `npm ci`、`npm run build`，然后 `npm start`。默认服务为 `http://127.0.0.1:4173`，模型和工具循环由本项目自建内核执行。CLI 在另一个终端运行 `npm run harness -- run "检查当前项目"`；默认修改与终端命令需要明确审批。

本机模型、技能和资料配置见 [内核协议](../docs/harness/kernel.md)，命令见 [CLI](../docs/harness/cli.md)。默认模型服务沿用项目已有 OpenCode 配置；其他兼容服务通过环境变量指定。`start:legacy-dsh` 才使用旧 DSH 内核。未完成能力仍按全量清单逐项推进。

## 使用

当前目标已升级为完整Harness，推荐启动：

```powershell
npm run build
npm start
```

打开`http://127.0.0.1:4173/`，顶栏“项目与运行”可为工作区绑定真实目录，浏览/搜索文件、查看Git变更、运行队列与记录。输入器发送后进入服务端执行；默认先询问，审批卡显示真实操作。刷新后任务继续，可在运行面板审批、停止、核对记录并显式同步结果；服务重启不自动重放排队或未完成任务。

DSH继续提供模型与文件工具，终端每次单独审批，以宿主身份执行、不提供OS沙箱。默认模型DeepSeek V4.1 Flash；本机DSH安装位置及凭据沿用下文设置。高级模型/原生MCP与技能配置可通过`HARNESS_PROVIDER`、`HARNESS_MODEL`、`HARNESS_PATCHES`覆盖，图形扩展管理尚未交付。完整边界见[宿主协议](../docs/host-contract.md)。

首次打开包含可编辑的参考工作区。通过侧栏的工作区菜单创建空白工作区；所有修改保存在当前浏览器，设置中支持导出、导入全部内容。

- **阅读与画布**：主聊天开启就是无限画布；每个节点就是完整会话窗口。点击靠近并居中，退远自然露出周围，正文、草稿与滚动保留。
- **开始聊天**：空白工作区直接显示输入框；新建无需先命名，首条提交的问题生成本地短标题，支持随时手动改名。未发送的草稿在切换和新建时保留。
- **视野操作**：空白处滚轮缩放，拖动平移；可读会话内普通滚轮阅读，Ctrl/捏合以指针为中心缩放。聚焦/全貌按钮只移动摄像机。
- **切换与返回**：侧栏会话平列，直接选择不积累路径；沿原句进入才保留来路，底部可返回。每主聊天单独保存摄像机。
- **分支与局部**：选中文字或使用消息操作，明确上下文范围；创建的会话窗口加入同一画布。
- **整理**：拖动窗口标题调整位置，整理菜单用于收纳或移出；来源保持不变。
- **引用**：选中文字后选择引用目标；引用出现在目标草稿中，发送前可以移除。
- **带回**：分支底部选择带回结论，编辑后加入原来源讨论的待发送引用。
- **上下文与导出**：输入区可设置讨论指令、来源开关、逐条排除与历史条数，检查请求内容；可复制或下载当前讨论/所属画布的Markdown，草稿默认不导出。
- **长历史**：初次分批显示，索引/搜索可补入目标；有阅读位置时兼容完整前缀恢复。上下文面板可生成或手写摘要，审核后应用，随时恢复原文。
- **修订**：提问旁“编辑为修订分支”保留原历史，新问题进入新分支草稿。
- **重新生成**：正文默认呈现本轮最新回答，页码与箭头可逐版查看，长文中保留返回最新入口；历史查看不改变发送上下文，可从原版分支继续。后续请求采用最近有内容的版本，空失败/空停止不会丢失此前答案语境。旧的连续纯文字重复回复在下一次明确重新生成时归组，工具与审批记录独立保留。
- **附件**：已保存附件可本地预览文字或缩放图片，并下载原文件；连接可显式开启文字和图片发送，不支持的文件保留草稿。
- **对照**：摄像机同时框住两个已有窗口，各自保留输入器和草稿。

静态预览未接入适配器时，发送按钮保存本地记录。默认Harness服务接入后提供真实模型回复、工具活动、审批和提问，详见 [宿主协议](../docs/host-contract.md)。

## 使用本机 OpenCode Go 连接

`npm run start:dsh`是此前的只读兼容入口（需先build），仍打开`http://127.0.0.1:4173/`。其能力限于本地读取/搜索；当前完整工作流使用上方`npm start`。独立DSH运行目录位于`ui/.local/dsh-runtime`，用户原DSH配置不修改。

本次临时接入不开放文件修改、终端或审批，SDK提交消息后更新正文，尚无逐token输出；网页搜索需要额外提供方凭据且未在本次验证。接入方式和上下文边界见[宿主协议](../docs/host-contract.md)。纯文字Go路线保留如下。

```powershell
npm run build
npm run start:go
```

打开 `http://127.0.0.1:4173/`，独立入口自动连接本机服务。默认使用已实测的 `deepseek-v4.1-flash`，`glm-5.3-flash`保留为可选项；`OPENCODE_GO_MODELS`可用逗号列出账户实际可用的模型ID。已有讨论会保留其模型选择，可从输入区切换。服务先读取`OPENCODE_GO_API_KEY`环境变量，否则读取当前用户OpenCode的`~/.local/share/opencode/auth.json`中`opencode-go`凭据。只在本机进程使用，不传给浏览器或写入项目。

需要代理时，在同一终端先设置`$env:NONLINEAR_PROXY='http://127.0.0.1:7890'`；不设置则直连。`PORT`可覆盖4173。普通`npm run preview`仍是静态预览，不自动连接模型；嵌入入口也不自动连接。启用Go服务后，刷新页面会重新发现连接，当前页面可在连接配置中断开、调整或重新启用。

此路线支持真实文字流、停止、上下文、摘要与UTF-8附件，不运行终端、访问本机工作区或执行工具。Go面向编程代理请求，模型范围与额度以[官方说明](https://opencode.ai/v2/docs/console/go/)和账户实际响应为准。真实网络检查需显式设置`LIVE_GO=1`后运行`node scripts/verify-go-live.mjs`，会使用少量实际额度；普通测试全部使用夹具。

## 命令

```powershell
npm ci
npm run dev
npm run check
npm test
npm run build
npm run preview
npm run verify:ui
node scripts/verify-host.mjs
node scripts/verify-embedded.mjs
node scripts/verify-continuous-canvas.mjs
node scripts/verify-live-drag.mjs
node scripts/verify-management.mjs
node scripts/verify-voice.mjs
node scripts/verify-design.mjs
node scripts/verify-completion.mjs
node scripts/verify-permission.mjs
node scripts/verify-controls.mjs
node scripts/verify-ue-flow.mjs
node scripts/verify-entrypoints.mjs
node scripts/verify-features.mjs
node scripts/verify-history-summary.mjs
node scripts/verify-ux-layout.mjs
node scripts/verify-reading-density.mjs
node scripts/verify-regeneration.mjs
node scripts/verify-composer-dock.mjs
node scripts/verify-dsh-ui.mjs
npx tsx scripts/verify-harness-ui.ts
```

浏览器验证默认检查已启动的生产预览 `http://127.0.0.1:4173`，使用本机 Chrome。可通过 `UI_URL` 和 `PLAYWRIGHT_CHANNEL` 指定其他入口和浏览器。脚本使用独立浏览器上下文，不修改用户正在使用的工作区。接入验证仅使用明确的测试适配器，不执行真实模型或命令。

DSH界面检查会拦截所有模型请求。真实本地工具检查需显式设置`LIVE_DSH=1`运行`node scripts/verify-dsh-live.mjs`，消耗少量实际额度；仅检查自动创建的`ui/.local/dsh-check/probe.txt`及随机标记。其路径假设`NONLINEAR_WORKSPACE`为项目根。

语音检查使用浏览器识别接口替身，验证最新草稿追加、拒绝权限、离开时停止与迟到结果隔离；不会开启真实麦克风。宿主检查同时验证模型/权限传递、重新生成和实际剪贴板内容。

## 源码地图

```text
src/
  App.tsx                  界面编排、路径、对照和跨讨论操作
  integration.ts           宿主可以调用的公开 UI 接口
  embedded.tsx             专用容器挂载与卸载入口
  styles.css               色彩、基础控件、布局与响应规则
  components/
    Canvas.tsx             持续画布、真实会话窗口、摄像机与来源连线
    canvas-layout.ts       自动放置的尺寸与无重叠位置
    Conversation.tsx       文档呈现、引用、编辑器和会话状态
    Navigation.tsx         工作区、主聊天内会话列表、搜索、设置与弹窗
  domain/
    types.ts                数据和宿主协议类型
    store.ts                领域操作、导航、撤销与持久化
    validation.ts           导入和恢复的数据边界
    seed.ts                 可编辑的参考内容
  codex/                    实际复用的还原组件、适配器与来源记录
tests/                      有效语义和恢复行为的回归测试
scripts/                    构建启动器、浏览器验证与截图
```

## 保存与恢复

Harness运行记录单独保存在本机服务的`ui/.local/harness/`，浏览器导出不包含它们；迁移机器时需分别保留。浏览器关闭不停止后台任务，刷新后从“项目与运行”处理；聊天结果需明确同步回原讨论。真实完整链路验证需显式设置`LIVE_HARNESS=1`后运行`npx tsx scripts/verify-harness-live.ts`，使用少量真实模型额度并仅写入脚本自建临时项目。普通`verify-harness-ui.ts`使用独立夹具服务，不调用模型。

消息、草稿、附件、引用、位置、主题和工作区分别保存。写入以 250ms 批处理，在离页或进入后台时立即保存。保存失败、数据损坏和多标签页冲突会明确提示；发生冲突的页面暂停覆盖，允许先导出再重新加载。

附件以本地数据保存，单个上限 2 MB。浏览器总配额可能较小；接近配额时应导出备份。导入会验证版本、消息、来源快照、嵌套环和唯一 ID。运行状态不会在刷新后冒充继续执行：部分回复保留，未处理请求失效。

## 快捷键

| 按键 | 操作 |
| --- | --- |
| Ctrl / ⌘ + K | 全文搜索 |
| Ctrl / ⌘ + N | 新讨论 |
| Ctrl / ⌘ + \ | 切换侧栏 |
| Ctrl / ⌘ + Z | 在编辑器外撤销整理 |
| Enter / Shift + Enter | 发送 / 换行，兼容输入法组合输入 |
| Esc | 关闭当前浮层或收起局部讨论 |
| ? | 使用指南 |
| 画布聚焦后 + / − / 0 | 放大 / 缩小 / 适合窗口 |
| 画布聚焦后方向键 | 平移 |

## 连接模型服务

打开偏好设置 → 会话连接 → 连接模型服务，填写含版本路径的服务根地址和模型ID；可先读取模型列表。配置支持Chat Completions兼容服务，启用后直接从输入器发送。可命名保存地址、模型与附件选项，刷新后需明确重新启用；访问密钥仅在本次页面内存中使用，不写入配置或备份。服务端需允许页面跨域访问，推荐使用本机代理。

该连接不执行本机命令。按所选服务的实际能力，可显式开启UTF-8文字附件和图片发送；不支持的文件在提交前报错并保留草稿。宿主适配器可另外提供工具和审批能力。浏览器语音由系统识别接口与用户麦克风授权决定；界面不会伪造识别或模型结果。完整边界见`docs/host-contract.md`。

`node scripts/verify-new-chat.mjs` 在独立生产上下文检查空白工作区直接输入、无命名新建、草稿保留、首问标题、手动改名及刷新。默认使用静态4175，并拦截本地模型发现请求。
