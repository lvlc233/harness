# @new-harness/studio

对话优先的 Harness 工作台：静止时只有一个输入框，没有导航与预置面板。第一条消息由路由模型决定用哪个 Agent 模式回答；对话需要另一个模式时，宿主在同一个会话上切换，界面随之变形。文件、会话、任务、用量、轨迹、扩展、设置与插件表面都在对话需要时被召唤。React 19 + Vite。

和 `apps/client` 一样由 `apps/web` 伺服；构建产物在 `apps/studio/dist`。

## 结构

- `src/conversation`：常驻层——裸空态、时间线、markdown、工具活动、审批、计划评审、附件、输入区、运行状态。
- `src/surfaces`：被召唤的表面。`frame.tsx` 是共用的面板/纸页/舞台/命令中心外壳；`content/` 放内建表面；`content/index.ts` 导出注册项。
- `src/runtime`：表面栈（`surfaces.tsx`）、模式路由（`router.ts`）、模式投影（`mode.ts`）、Studio 外观（`appearance.ts`）、命令中心、UI 插件桥（`plugin-surfaces.ts`）。
- `src/ui`：图标、会话条、toast、错误边界。
- `src/styles`：纸白/中性 tokens、base、外壳、对话与表面样式。

## 运行

```sh
# 宿主在 4173；studio 的 dev server 把 /api 与 /ui-plugins 代理过去
npm run web:serve -- --port 4173
npm run studio            # Vite，5173
```

代理会去掉 `Origin`：宿主拒绝跨源写请求且不发 CORS 头，浏览器必须始终看到同源请求。

构建后由宿主伺服：

```sh
npm run build:studio
HARNESS_DIST=apps/studio/dist npm run web:serve -- --port 4173
```

`HARNESS_DIST` 必须指向带 `index.html` 的目录。

## 路由：输入决定模式

对话是唯一常驻界面。每次空闲发送时，输入区把消息、一小段最近对话与可召唤表面清单发给 `POST /api/session/route`；宿主用一次真实模型调用返回 `{ mode, reason?, ui? }`。随后：

- **界面意图**：用户说“看会话 / 打开文件 / 看任务 / 看用量 / 打开设置”时返回 `ui.open-surface`，输入区直接打开对应表面而不是发消息；“清空会话”返回 `ui.clear-sessions`，打开确认纸页；“新建会话”返回 `ui.new-session`。
- **模式**：还没有打开的会话时把判定结果记成草稿模式；已有会话且模式不同时调 `POST /api/session/mode`；宿主释放 harness、用同一个 sessionId 和新模式恢复，历史与记录继续，能力组织改变；
- 界面用一条轻提示展示切换，并同步模式标签、输入区 placeholder、计划入口与模式契约决定的控件。

路由失败时显示宿主原文并提供重试，消息不发送、模式不默默回落。运行中 `Enter` 仍然排队（`POST /api/session/queue`），`⌘↵`/`Ctrl ↵` 注入当前轮（`POST /api/session/steer`），停止按钮取消本轮。清空是破坏性操作：`DELETE /api/sessions` 删除当前 home 下全部已保存会话并启动一个全新会话；只在空闲时可用，且必须确认。

## 表面

除对话外，一切是 `SurfaceDef`：

- `panel`：右侧表面（文件、任务、用量、轨迹、子代理）
- `sheet`：居中纸页（会话、扩展、设置）
- `stage`：铺满画布的舞台（插件的 `stage` 行）
- `command`：命令中心；静止时进入其余一切的门

`⌘K` 打开命令中心，`⌘,` 打开设置，`esc` 关闭最上层表面。

UI 插件是第二条供给线：`GET /ui-plugins/boot.json` 的每一行都会变成一个表面（`plugin:<rowId>`）：`stage` → 舞台、`overlay` → 纸页、`inspector` → 面板。插件通过共享的 Cordis 宿主（`@new-harness/client-ui-plugin-host`）懒加载，按 `entry.rev` 热替换；宿主 release 变化时整页重载。

## 外观

Studio 使用自己的外观（`harness.studio.appearance`）：默认纸白，另一种是中性暗色，没有蓝光与渐变。`src/runtime/appearance.ts` 是 `data-theme` / `data-motion` 的唯一写入者；表面与命令中心读它，而不是旧工作台的 theme。

## 数据诚实

表面只渲染宿主报告的东西：会话、模式、模型、文件、任务、作业、用量、轨迹、子代理、插件与 profile 行。后端没有暴露的操作（设置写入、终端、会话改名/删除、轮次重试、审批自由文本）没有界面。错误显示服务端原文；空态说明缺什么，不编数据。

## 检查

```sh
npm run check --workspace @new-harness/studio
npm run build --workspace @new-harness/studio
```

视觉契约在真实宿主上按页面验收；共享部分由 `apps/client` 的模型行测试与 plugin-host 契约测试覆盖。
