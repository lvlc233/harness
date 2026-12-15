# UI 插件表面模式更换 TODO

## 结论

旧 `slot` 模型仍在主线；`idea/context-audit-card` 只改了单个插件，没有把模型换掉。下一步把 UI 插件的「入口、形态、内容、位置」拆开，一次性替换旧 `slot`，不留兼容别名。这份文件供专业团队 review。

## 要换掉的旧东西

- `packages/client-ui/plugin-host/src/index.ts`：`UiPluginSlot = 'stage' | 'overlay' | 'inspector' | 'dock'` 同时表达显示形态和 dock 入口；`UiPluginRow` / `UiPluginRowDef` 用 `slot`；启动图校验用 `SLOT_NAMES`；热替换也比较 `slot`。
- `apps/hostd/src/hostd.ts`：`UI_PLUGIN_SLOTS` 与本地 `UiPluginRow` 再写一份 slot 联合；清单校验按 slot 收行。
- `apps/studio/src/runtime/plugin-surfaces.ts`：`kindOf()` 把 slot 映射成表面类型；`dock` 同时变成隐藏表面和会话条 chip（入口与形态混在一起）。
- 文档：`packages/client-ui/plugin-host/README.md` / `README.zh.md` 的 slot 段；`apps/studio/README.md` / `README.zh.md` 的插件表面段；`docs/项目架构.md` 的插件清单示例。
- 测试：`packages/client-ui/plugin-host/tests/ui-plugins.spec.ts`、`apps/web/tests/server.spec.ts` 里钉住 slot 的断言。
- 插件：`prototypes/context-audit-ui-plugin/package.json` 仍是 `inspector`，`styles.css` 有 `.surface-dock:has()` 覆盖壳布局；分支 `idea/context-audit-card` 已有 overlay/sheet 卡片版，未并入主线。本地 `.harness/ui-plugins/ideas` 用 `dock`（不进版本库）。

## 改成什么

- 清单把入口和形态分开：`entry`（命令中心、会话条 chip 等入口）、`form`（内联 / 聚焦 / 环境；具体容器由壳决定）、`component`（插件只画自己的内容）。
- 插件不声明宽度、坐标、层级、焦点陷阱；容器、焦点、关闭、位置、用户拖动/钉住与位置记忆归壳，位置属于用户。
- 数据只走通用口（record view、action、present 等）；壳不出现插件 id 或插件业务名。
- 旧 `slot` 字段和四值联合删除；旧清单按坏格式直接报错，不写兼容读取。插件、文档、测试同一轮改完。

## TODO

- [ ] 评审定稿 `form` 与 `entry` 的字段形状和取值；只为真实插件需要的形态定义，不提前造 slot。
- [ ] plugin-host：替换 `UiPluginSlot` / `UiPluginRow` / `UiPluginRowDef` / `SLOT_NAMES`，`boot.json` 与热替换比较跟着换。
- [ ] hostd：删除 `UI_PLUGIN_SLOTS` 和本地 slot 联合，清单校验只认新 row schema。
- [ ] studio：`plugin-surfaces.ts` 拆成「入口注册」和「形态 → 壳容器」两段，保留无插件、加载失败、热替换现状。
- [ ] 清样式边界：壳容器类归壳，插件只命中自己的前缀；审查并删掉 `.surface-dock:has()` 和任何壳选择器。
- [ ] 迁移 `context-audit` 到卡片主视图（可基于 `idea/context-audit-card`），迁移 `ideas` 为 dock 入口 + 轻量悬浮形态；旧写法删掉。
- [ ] 更新 plugin-host、studio 的中英文 README 和 `docs/项目架构.md` 示例。
- [ ] 先写新契约测试再删旧断言，更新 `ui-plugins.spec.ts`、`server.spec.ts` 及所有 slot 相关用例。
- [ ] 验证：`npm run check`、`npm test`、`npm run build:studio`；实际起服务看命令中心打开、dock chip 打开、热替换、卸载插件、加载失败可见。
- [ ] 收尾全仓搜旧 slot 名称与插件里的 `.surface-*` 选择器，残留为零。

## 给评审看的问题

- `entry` / `form` 的取值是否够小；内联消息入口、并排这类需求是否等真实插件出现再加。
- 用户拖动、钉住、位置记忆归这次改造还是壳的独立任务；契约先保证插件不写位置。
- 本地 `.harness` 里的旧清单不进库，部署时按新格式重装或改写。
