记录:
这个项目的核心体验在于不同的Agent模式的切换。
- ui变化归ui层
- 工具启用、权限、(skill的加载是harness处理的,工具选择,存储位置,sandbox,会话等等;)归harness层
    - 启动级别
    - 配置级
- Agent模式归Agent层

harness中的不是工具或者skill，那些都只是数据，真正有的是`能力`:
- 加载工具的能力
    - 我们需要构建一个标准的可扩展的工具协议
- 记载skill的能力
- 存储数据的能力
    - 工作区分区能力
- sandbox标准化
- 供应商能力
- Agent 模式装配

harness首先回答有没有,而不是实现;因此有什么样子的工具,不能说明是怎么样子的harness

harness由这些东西所构成




