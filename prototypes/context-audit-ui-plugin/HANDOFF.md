# 上下文审计：卡片式主视图（创意分支 idea/context-audit-card）

## 是什么

上下文审计表面从 `inspector` 右栏改为 `overlay`（Studio 的 `sheet` 纸页主视图）：宽 760px 的居中卡片，表格、河流图、步骤卡都在同一张纸内滚动；插件不再用 CSS 改 `.surface-dock` 布局。

## 入口

- 打开：`http://127.0.0.1:4320/`，`Ctrl+K` 搜「上下文」。
- 源码：`prototypes/context-audit-ui-plugin/`；同步到 `.harness/ui-plugins/context-audit/` 的三个文件即可热替换。
- 截图：`prototypes/context-audit-ui-plugin/screenshots/card-overview.png`。

## 这一版验证什么

壳提供卡片容器与关闭/焦点，插件只画内部内容；宽版布局下原有功能（构成、河流、跟随最新、固定对比、块展开、缓存归因、真实回执）不丢。

## 真实与边界

- 数据仍只来自 `GET /api/record-views/context-audit`；结构估算与真实缓存回执分开标注，旧会话显示「暂无」。
- 打开时是聚焦卡片（有遮罩，暂时盖住对话），Esc/关闭后回到对话。要求对话同时可见的并排形态属于 Studio 壳的能力，不在插件里用 CSS 硬覆盖。

## 改动文件

- `prototypes/context-audit-ui-plugin/package.json`：row slot `inspector` → `overlay`。
- `prototypes/context-audit-ui-plugin/styles.css`：删掉 `.surface-dock:has()` hack，补宽版卡片布局。
- `prototypes/context-audit-ui-plugin/client.js`：注释对齐当前形态。
- `prototypes/context-audit-ui-plugin/screenshots/card-overview.png`：实拍截图。
