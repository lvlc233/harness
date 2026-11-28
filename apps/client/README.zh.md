# @new-harness/client

工作台前端：React 19 + Vite，构建产物 `dist/` 由 `apps/web` 服务。

## 结构

- `src/app`：宿主入口（`main.tsx`、`App.tsx`），只有布局、状态与内容区装配。
- `src/ui`：UI 行装配。`rows.ts`（行类型与 `resolveRows`）、`defaults.ts`（默认行）、`UiSlot.tsx`（按 slot 渲染，每行独立 ErrorBoundary）、`overrides.ts`（`/ui.rows.json`）、`plugins.ts`（`/ui-plugins/` 运行时插件）。
- `src/styles`：全局样式，`main.tsx` 统一引入。
- `public/ui.rows.example.json`：行覆盖示例，改名 `ui.rows.json` 才生效。

界面本身在 `packages/client-ui/*`：`core`（store、类型、`/api` 运行时）、`kit`（弹窗与基础件）、`shell`（骨架），以及 `chat`、`inspector`、`files`、`tasks`、`insights`、`extensions`、`settings`、`terminal`、`palette`。

## UI 行

内容区按挂载点装配，`slot` 只有 `stage`（主区域）、`overlay`（浮层）、`inspector`（右侧面板）。每个 `client-ui` 包导出 `manifest = { id, slot, component }`；`resolveRows` 支持按 id 覆盖、`disabled` 删除、`use` 换成另一个已注册行的组件、`order` 排序。

## UI 插件

`<home>/ui-plugins/*.js`（ESM）由 `apps/web` 服务到 `/ui-plugins/`，页面启动时读取 `/ui-plugins/index.json` 并逐个运行时 `import()`。插件默认导出：

```js
export default {
  id: 'hello',
  rows: [{
    id: 'hello',
    slot: 'stage',
    title: '你好',
    render: (props, api) => api.h('div', null, 'hello'),
  }],
}
```

`api` 是 `{ React, h, Fragment }`（宿主 React 19，插件不需要自己打包 React）。同 id 覆盖内建行，新 id 追加；加载失败只告警跳过，不影响页面。插件是本地受信代码，加载即执行，协议不含沙箱。

## 开发

```sh
npm run build:client          # 在仓库根执行：tsc + vite build
npm run web                   # 构建后启动 host
npm run web:serve             # 跳过构建，直接用已有 dist
```
