# 来源

- 仓库：`deepseek-ai/DeepSeek-Harness`（本地检出 `G:\work\deepseek-harness`）
- 提交：`2e39e704`（`dsh-v0.2.2-rc.5`）
- 许可证：MIT（见 `LICENSE`）
- 路径：`packages/client/modules`（node half `src/index.ts`，browser half `src/client/`）

# 用途

决策 16（UI 插件协议对齐 DSH）的移植基线。`vendor/` 不参与工作区、不参与 tsc，先保留原文，按切片改写进 `apps/client` 与宿主：

1. browser half 的 boot graph / 模块表 / lazy-CJS 入口；
2. 宿主侧 combo 路由与制品 revision；
3. 安装流（profile 安装 → 扫描 `newHarness.client` 清单）。

逐字相同的部分保持原样，适配时只写差异；每个切片完成后删除已经搬走的原文，不长期留副本。
