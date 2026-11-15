# Resources

这个文件只放外部资源的落点，不重复 `SKILL.md` 和动作包里的内容。

## 本机已装

- `@sutong12/dsh-mcp-lazy`：MCP 管理器，新服务器走它注册，别直连
- `codebase-memory-mcp`：本项目的 tree-sitter 知识图谱，符号/调用链检索
- `dsh-plugin-save-token`：工具输出压缩，已经在跑

配置都在 `~/.dsh/profiles/desktop/cordis.patch.yml`，新服务器照现有的 `insert` 块加，`autoActivate: false` 加 `routingHints`。

## 可选装

- grep.app MCP：`github.com/ai-tools-all/grep_app_mcp`，跨公开仓库搜片段
- serena：`github.com/oraios/serena`，符号级定位与替换，起法 `uvx --from git+https://github.com/oraios/serena serena start-mcp-server`。Windows 上有连不上的报告，`uvx` 用绝对路径
- shadcn MCP：`ui.shadcn.com/docs/mcp`，组件源码直接落进项目
- ast-grep：`github.com/ast-grep/ast-grep`，结构化搜索替换，`sg` 命令
- Morph Fast Apply：`morphllm.com/fast-apply-model`，把「原文 + 稀疏改动」合成新文件，适合改动比例大又不想整文件重写的情况。有 MCP 工具形态
- Ponytail：`github.com/DietrichGebert/ponytail`，决策梯提示词，管「该不该写」

## 调用处的落点

这些是相对**当前项目**的路径，不是相对本 skill：

- `vendor/<name>/`：搬进来长期维护的第三方源码，文件头记来源和版本
- `src/components/ui/`：registry 组件落点
- `tmp/ref/`：只用于对照的临时副本，对照完删除
