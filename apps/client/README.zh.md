# @new-harness/client

工作台前端：React 19 + Vite，构建产物 `dist/` 由 `apps/web` 服务。

## 结构

- `src/app`：宿主入口（`main.tsx`、`App.tsx`），只有布局、状态与内容区装配。
- `src/ui`：UI 行装配。`rows.ts`（行类型与 `resolveRows`）、`defaults.ts`（默认行）、`UiSlot.tsx`（按 slot 渲染，每行独立 ErrorBoundary）、`overrides.ts`（`/ui.rows.json`）、`useUiRows.ts`（按默认行 → 插件行 → `/ui.rows.json` 覆盖装配）。
- `src/styles`：全局样式，`main.tsx` 统一引入。
- `public/ui.rows.example.json`：行覆盖示例，改名 `ui.rows.json` 才生效。

界面本身在 `packages/client-ui/*`：`core`（store、类型、`/api` 运行时）、`kit`（弹窗与基础件）、`shell`（骨架），以及 `chat`、`inspector`、`files`、`tasks`、`insights`、`extensions`、`settings`、`terminal`、`palette`。

## UI 行

内容区按挂载点装配，`slot` 只有 `stage`（主区域）、`overlay`（浮层）、`inspector`（右侧面板）。每个 `client-ui` 包导出 `manifest = { id, slot, component }`；`resolveRows` 支持按 id 覆盖、`disabled` 删除、`use` 换成另一个已注册行的组件、`order` 排序。

## UI 插件

插件是 `<home>/ui-plugins/<dir>/` 下的包目录，含 `package.json` 与 `client.js`（ESM）。宿主扫描目录合成启动图 `GET /ui-plugins/boot.json`：按 `inject` 拓扑排序，缺失/成环/被禁用的插件剔除并写进 `warnings`；页面读图后按行懒加载 `client.js`（首次渲染才 import）。

```json
{
  "name": "@local/ui-hello",
  "newHarness": {
    "client": {
      "platform": "web",
      "inject": ["@new-harness/client-ui-core"],
      "rows": [{ "id": "hello", "slot": "stage", "title": "你好" }]
    }
  },
  "exports": { "./client": "./client.js" }
}
```

```js
export default function apply(api) {
  return { render: { hello: (props) => api.h('div', null, 'hello') } }
}
```

`apply(api)` 每个插件只执行一次，运行在自己的 Cordis fiber 里；`api` 是 `{ React, h, Fragment, modules, ctx, provide, get, effect }`：

- `ctx` 是插件真实的 Cordis Context；`provide/get/effect` 代理到 `ctx.provide/ctx.get/ctx.effect`，fiber 卸载时服务级联撤回、effect cleanup 自动执行。插件可以自己用 `ctx.inject([...], cb)` 声明服务级依赖。
- `modules` 是固定共享模块表（`react` / `react-dom` / `react-dom/client`）；插件在 `newHarness.client.external` 里声明用到的模块，缺一个就跳过该插件。
- `provide(name, value)` / `get(name)` 是 Cordis 服务；`inject` 声明的插件先应用。
- 返回值是 `{ render: { [rowId]: (props) => ReactNode }, dispose? }`；`dispose` 与可选的 `newHarness.client.styles` 样式 link 都注册成 fiber effect，卸载时删除。

热替换：宿主通过 `GET /ui-plugins/events`（SSE）推 revision，页面按 `entry.id + entry.rev` diff——新增只注册行，变更先 `await fiber.dispose()`（级联清 effect/服务/样式）再应用，移除直接卸载 fiber 与行。`release`（宿主 version + commit）不同才整页重载；sync 失败也重载兜底。同 id 覆盖内建行、新 id 追加，`ui.rows.json` 继续叠加在上层。禁用插件：`<home>/ui-plugins/config.json` 的 `{ "disabled": ["@local/ui-hello"] }`。插件是本地受信代码，加载即执行，协议不含沙箱。

## 开发

```sh
npm run build:client          # 在仓库根执行：tsc + vite build
npm run web                   # 构建后启动 host
npm run web:serve             # 跳过构建，直接用已有 dist
```
