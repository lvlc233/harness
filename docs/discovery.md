# 文件路径发现

原生项目工具 `glob` 复用本机 ripgrep 的 `--files --null` 取得遵守 ignore 的候选，再由 MIT 依赖 picomatch 匹配用户模式；避免 ripgrep 正向 --glob 覆盖 ignore。用户模式不通过 shell。输出使用 NUL 分隔以保留带空格与换行的文件名；返回项目相对路径，统一为 `/`。

遵守 ripgrep 默认 ignore 与隐藏路径策略，额外排除 node_modules、.git 和 .local。每个结果再次检查真实路径与内核保护目录，不跟随越界链接。最多返回 200 个文件；扫描达到上限时标记 truncated。子进程有 10 秒及 1 MiB 输出预算，超预算明确失败，支持取消。没有命中不等于隐藏或被 ignore 的文件不存在。

依赖本机 rg；缺失或超预算时返回可见错误，不假造空结果。正文搜索仍使用 search，目录浏览使用 list。
