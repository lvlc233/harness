# 插件工坊（UI 插件）

给 Agent 用的“候选器官”工坊：写下一个想要的界面，先 `forge` 成候选；试穿满意后 `keep` 才进入已安装，也可 `discard` 丢弃或 `remove` 移除已安装项。保留与移除后由 Studio 热替换表面。

## 入口

- 源码：`prototypes/harness-workshop-ui-plugin/`
  - `package.json`：`@local/harness-workshop`，`newHarness.client.platform = "web"`，stage 行 `{ id: "workshop", slot: "stage", title: "插件工坊" }`，`external: ["react"]`，`styles: ["styles.css"]`。
  - `client.js`：默认导出 `apply(api)`，返回 `render.workshop`。
  - `styles.css`：全部收在 `ws-` 前缀内，使用 Studio 的纸白主题变量。
- 装载：把整个目录放进 `<home>/ui-plugins/harness-workshop/`。Studio 打开「插件工坊」舞台，或在命令中心（Ctrl+K）按标题搜到。
- 只调宿主的这些接口：
  - `GET /api/ui-plugins/workshop`（`cache: 'no-store'`，无 body）
  - `POST /api/ui-plugins/workshop/forge`，body `{ title }`，有值时加 `description`、`body`
  - `POST /api/ui-plugins/workshop/keep`，body `{ id }`
  - `POST /api/ui-plugins/workshop/discard`，body `{ id }`
  - `POST /api/ui-plugins/workshop/remove`，body `{ id }`

## 看哪三处

1. **上半「新造一个界面」表单**（`client.js` 的 `forge`）：标题必填，空标题时提交按钮禁用；空白 description/body 不进 body。提交中禁用输入与提交。成功后清空草稿、提示候选已生成，并重新 GET 列表；失败在提示条显示真实错误原文并保留草稿。forge 返回候选本身或 `{ candidate }` 两种形状都能取到标题。
2. **候选列表**（`client.js` 的 `CandidateCard`）：每张卡显示标题、时间、id、描述（缺省为“暂无描述”）。「试穿（保留）」发 `/keep`，「丢弃」发 `/discard`；进行中的按钮文案变为“保留中…/丢弃中…”，并禁用所有操作按钮。失败显示 `保留失败：…` / `丢弃失败：…` 或 `生成候选失败：…`，后面是服务端错误原文。空态为“还没有候选”。
3. **已安装列表与页头**（`client.js` 的 `InstalledCard`、`Workshop`）：每张卡显示标题、id、描述，「移除」发 `/remove`；区域说明写明保留或移除后 Studio 会热替换表面、命令中心（Ctrl+K）里按标题能搜到新表面。页头有刷新按钮（刷新中禁用）；空态为“还没有已安装的界面”；首次加载显示“正在读取工坊…”；读取失败显示错误块和「重试」，不显示空态；已有数据后刷新失败保留旧列表并显示“读取工坊失败：原文”提示条。

## 已知边界

- 宿主端的 `/api/ui-plugins/workshop*` 端点不在本目录里；宿主尚未提供时，页面会把请求失败的真实原文显示出来。
- 只做候选的生成、保留、丢弃和已安装项的移除；不编辑已生成内容，不提供候选搜索或排序（顺序按接口返回）。
- 列表在首次打开、点「刷新」以及每次成功操作后重新 GET；不订阅 SSE、不轮询。
- keep/discard/remove 成功只认 2xx（不解析响应体）；forge 必须返回合法 JSON。
- 候选时间接受 ISO 字符串与秒/毫秒时间戳，按浏览器本地时区显示；解析失败原样显示，缺失显示“时间未知”。
- 验证：已用 jsdom + React 19 对 mock 宿主跑过初始加载、空态、加载失败/重试、保留/丢弃/移除请求、进行中禁用、forge 两种返回形状与字段缺省、失败原文展示；并用 mock 数据在 1440px 下看过布局。未接入真实宿主的工坊端点。
