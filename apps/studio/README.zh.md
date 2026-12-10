# @new-harness/studio

对话优先的 Harness 工作台：静止时只有一个输入框和一行极简入口（当前模型、命令中心、设置），没有导航栏与预置面板。每次空闲发送由路由模型决定用哪个 Agent 模式回答（会话固定了方式时除外）；判定结果与当前方式不同时，宿主在同一个会话上切换到新模式，界面随之变形。文件、会话、任务、用量、轨迹、扩展、设置与插件表面都在对话需要时被召唤。React 19 + Vite。

唯一的 Web 壳。正式路径下 `apps/web` 伺服 supervisor 当前 release artifact 里的壳；`HARNESS_DIST=apps/studio/dist` 是 dev 覆盖。

## 结构

- `src/conversation`：常驻层——裸空态、时间线、markdown、工具活动、审批、计划评审、附件、输入区、运行状态。
- `src/surfaces`：被召唤的表面。`frame.tsx` 是共用的面板/纸页/舞台/命令中心外壳；`content/` 放内建表面；`content/index.ts` 导出注册项。
- `src/runtime`：表面栈（`surfaces.tsx`）、按工具调用结算 dock 面板的运行投影（`projection.ts`、`surface-projection.ts`）、模式路由（`router.ts`）、界面动作结论（`ui-intent.ts`）、模式投影（`mode.ts`）、Studio 外观（`appearance.ts`）、命令中心、UI 插件桥（`plugin-surfaces.ts`）。
- `src/ui`：图标、会话条、toast、错误边界。
- `src/styles`：纸白/中性 tokens、base、外壳、对话与表面样式。

## 运行

```sh
# 宿主启动时必须有壳产物，先构建一次
npm run build:studio
HARNESS_DIST=apps/studio/dist npm run web:serve -- --port 4173   # 宿主在 4173
npm run studio            # Vite，5173；把 /api 与 /ui-plugins 代理到宿主
```

代理会去掉 `Origin`：宿主拒绝跨源写请求且不发 CORS 头，浏览器必须始终看到同源请求。

构建后由宿主伺服：

```sh
npm run build:studio
HARNESS_DIST=apps/studio/dist npm run web:serve -- --port 4173
```

`HARNESS_DIST` 必须指向带 `index.html` 的目录。

## 路由：每次空闲发送判定方式

对话是唯一常驻界面。每次空闲发送时，输入区把消息、一小段最近对话与可召唤表面清单发给 `POST /api/session/route`；宿主用一次真实模型调用返回 `{ mode, reason?, ui? }`。随后：

- **界面意图**：用户说“看会话 / 打开文件 / 看任务 / 看用量 / 打开设置”时返回 `ui.open-surface`，输入区打开对应表面，这句话同时作为一条用户消息进入会话并跑一轮；请求的表面不在注册表里时不打开，用 toast 说明缺了哪张表面，消息照发。“新建会话”返回 `ui.new-session`，先换到新会话再把这句话发进新会话；“现在是什么模式”返回 `ui.inspect-mode`，打开“当前方式”卡，消息照发。“清空会话”返回 `ui.clear-sessions`，只有这一条例外：在输入区上方出现两个词的内联确认（不是纸页），不发送、草稿保留。
- **模式**：有固定方式（会话头 `pinnedMode`）时路由次数为 0，消息直接进该方式。固定方式在每次空闲发送前从宿主会话头读（`GET /api/session`，按请求的会话），不读本地会话列表，所以另一个客户端设的 pin、刷新前留下的 pin 都生效。没有固定时每次空闲提交判定一次方式（Hybrid）；“当前方式”卡只写这个行为，不提供策略开关，也没有 `dynamic` 选项。宿主只把当前 harness 能力满足的方式放进候选集（`GET /api/modes` 的 `routable`）；路由器给了候选集之外的方式按路由失败处理。没有打开的会话时把判定结果记成草稿模式并用它建会话；已有会话把判定结果与会话头的当前方式比较，相同就直接发送，不同就先对请求的会话调 `POST /api/session/mode`（`pin: false`）等新 harness 建好再发送。宿主先建新 harness 再释放旧的，切换失败后会话仍可用；切换或路由失败都保留输入并显示宿主原文。排队消息（运行中 `Enter`、`POST /api/session/queue`）不重新判定，各自成为一轮、沿用会话方式。判定导致方式变化时在输入区上方出现一行提示（`方式换成 <展示名>：<理由>`，不含 id）。在“当前方式”卡里显式换方式同时会固定为新方式，“跟随系统选择”清除固定。固定方式只在会话头，不建第二份本地状态。

路由失败时显示宿主原文并提供重试，消息不发送、模式不默默回落；候选集之外与切换失败同样不发送，会话继续用旧 harness 服务。运行中 `Enter` 仍然排队（`POST /api/session/queue`），`⌘↵`/`Ctrl ↵` 注入当前轮（`POST /api/session/steer`），停止按钮取消本轮。清空是破坏性操作：`DELETE /api/sessions` 删除当前 home 下全部已保存会话并启动一个全新会话；只在空闲时可用，且必须经过内联确认。

## 表面

除对话外，一切是 `SurfaceDef`：

- `panel`：右侧 dock（文件、任务、用量、轨迹、子代理）。多个面板可以同时打开：垂直排列，各有自己的头、钉住与关闭；同一 id 再打开就是更新参数并提到最后，不同 id 加入 dock 而不是替换别人。
- `sheet`：居中纸页（会话、扩展、设置、当前方式）
- `stage`：铺满画布的舞台（插件的 `stage` 行）
- `command`：命令中心；动作搜索，不是主入口

纸页、舞台与命令中心是独占浮层：打开浮层不销毁 dock，关掉浮层回到 dock；浮层永远画在 dock 之上。

运行投影（`src/runtime/projection.ts`）按规则表把工具调用翻译成面板 claim——文件类（工具结果指向一个路径）与子代理类（`tool.kind === 'subagent'` 或 `delegate`/`team`/`subagent_*` 名字）。每个 claim 按面板 id 独立结算：运行中出现就打开，同一面板换了目标就更新参数并提到最后，运行结束后 2 秒各自收起。钉住的面板不自动收；用户手动打开的面板不被接管、也不会被自动收；换会话只收由运行打开的面板，手动面板保留。`useSurfaceProjection` 返回按面板 id 的钉住开关，`SurfaceOutlet` 给 dock 里每个面板渲染各自的 pin。新增一条规则就是规则数组里加一项；投影引擎与表面栈都不认识具体工具名。

第一屏是输入框、一行极弱的 Enter 提示和一行极简入口：当前 `<provider> / <model>`（打开设置→模型）、命令中心（`⌘K`）与设置齿轮。模型入口带一个状态点；模型目录读不到或没有模型时，输入框下多一行宿主原文原因与「打开设置」，正常时不显示。`⌘,` 打开设置，`⌘I` 打开当前方式，`esc` 先关最上层浮层，没有浮层时关焦点所在的面板。

UI 插件是第二条供给线：`GET /ui-plugins/boot.json` 的每一行都会变成一个表面（`plugin:<rowId>`）：`stage` → 舞台、`overlay` → 纸页、`inspector` → 面板。插件通过共享的 Cordis 宿主（`@new-harness/client-ui-plugin-host`）懒加载，按 `entry.rev` 热替换；宿主 release 变化时整页重载。

## 外观

Studio 使用自己的外观（`harness.studio.appearance`）：默认纸白，另一种是中性暗色，没有蓝光与渐变。`src/runtime/appearance.ts` 是 `data-theme` / `data-motion` 的唯一写入者；表面与命令中心都读它。

## 数据诚实

表面只渲染宿主报告的东西：会话、模式、模型、provider 配置、文件、任务、作业、用量、轨迹、子代理、插件与 profile 行。模型配置是唯一的写入口：设置→模型逐 provider 显示 `configured` 与 `catalogError` 原文（没返回模型也没有错误时写「该 provider 没有返回模型」），下面的「模型配置」通过 `PUT /api/llm` 把 `baseURL`、`apiKey` 与 `apiKeyEnv` 写进 `<home>/llm.json`（POSIX 上权限位 0600；Windows 上文件没有 POSIX 权限位，私密性完全等同 `<home>` 目录的 ACL——home 在用户目录内则随用户私有 ACL，home 在共享目录时同机其他本地用户可能可读）。宿主成功时返回新快照；被拒绝的请求（同时给 key 与环境变量名、空串、未知 provider）原样显示宿主原文，本地不写任何状态。key 只以宿主掩码出现。后端没有暴露的操作（终端、单条会话改名/删除、轮次重试、审批自由文本）没有界面；清空全部会话通过内联确认完成。错误显示服务端原文；空态说明缺什么，不编数据。

## 检查

```sh
npm run check --workspace @new-harness/studio
npm run build --workspace @new-harness/studio
```

视觉契约在真实宿主上按页面验收；共享部分由 `packages/client-ui/core` 的运行时契约测试与 plugin-host 契约测试覆盖。
