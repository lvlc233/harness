# Harness 开发边界

这是独立 Agent Harness，核心目标见 docs/requirements.md。内核、模型适配、工具、权限、会话与运行生命周期属于此仓库。DSH 仅作参考。

CLI、TUI、Web UI 或 App 是接入运行协议的客户端；不得在客户端中实现核心调度或维护第二份运行事实。clients/ 下放客户端。非线性对话是另一个作品集中的作品，不是 Harness 的领域模型。

复用来源与边界见 docs/repository-boundary.md。用户授权从自己的作品集复制界面代码；原件保留。来源代码所带第三方归属仍须保留。

主代理亲自实现，子代理仅用于实现后的独立复核。npm run check、npm test 是基本检查。真实副作用不可因恢复而自动重放；没有模型或适配器不生成假回复。
