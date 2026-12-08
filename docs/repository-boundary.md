# 仓库边界

这份文档只回答“什么代码放哪里、依赖往哪个方向走”。架构与用法看 `README.md`，未定项看 `docs/待决策.md`。

## 代码

- `packages/`：能力与契约的最小单位。一个包只做一件事；契约包（seam）定义接口，实现包提供实现，工具包面向模型，`client-ui/*` 是浏览器组件。
- `apps/`：入口与组装。`cli`、`web`、`client` 只调用 `@new-harness/base` / `@new-harness/profile` 与少数辅助包，不复制组装逻辑。
- 依赖方向：`apps → packages`，包之间用 `@new-harness/*` 包名与 `peerDependencies`；禁止跨包相对路径 import（`../other-package/src`）。
- 分层（core / agent / tools / session …）只是目录习惯与理解方式，不是运行时层级；真正的边界由包与依赖表达。
- 迁移副本不随仓库保留；若本地存在，不参与编译、不参考、不修改，新代码不得 import 它。
- 一个能力只有一个实现入口：新实现通过 seam 替换，不并行维护两条调用路径。

## 文档

- 长期文档放 `docs/`：`Philosophy.md`（定义）、`项目工程架构开发.md`（方向）、`待决策.md`（未定的架构选择）、本文件（边界）。
- 每个包必须有 `README.md` 与 `README.zh.md`，按九段结构镜像；架构、边界、用法、错误路径写 README，注释只解释代码本身。
- `packages/client-ui/*` 例外：它是浏览器组件包，导出是 React 组件而非包 API，不参与根仓的导出 JSDoc 门禁，由 `apps/client` 的 `tsc` 与页面验收覆盖。组件不写逐组件单测：9 个导出行 manifest 的包由 `apps/client/tests/client-ui-rows.spec.ts` 钉住「manifest → `DEFAULT_ROWS` → `resolveRows`」的装配契约，core/kit/shell/plugin-host 是共享运行时、骨架与插件宿主，不参与行装配。

## 过程与运行时

- `tmp/` 只放过过程产物（脚本、截图、临时 home、调试输出），不进 git，用完即删。
- 运行时数据不进仓库：`.harness/`、会话文件、日志、本地凭据由 `.gitignore` 排除。
- `docs/待决策.md` 记录需要人拍板的架构选择，不是任务清单；完成任务不往这里写进度。
