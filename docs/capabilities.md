# Harness 能力

能力是由组合方装配的一项职责。它可以提供操作，也可以约束操作。Run 提供生命周期，Agent Loop 决定如何在模型调用与工具执行之间推进。能力通过调用方接到这些入口。

| 能力 | 作用对象 | 装配位置 |
| --- | --- | --- |
| Plan | 一份有序的计划及其进度 | 上层持有计划实例，按需让 Agent 读取或更新 |
| 权限 | 一次待执行的操作 | 在执行前检查，由调用方提供规则及审批方式 |
| Sandbox | 一次实际执行的命令 | 用隔离执行器运行，命令及参数由调用方提供 |

例如，项目 Harness 可以暴露计划更新工具，将终端工具的请求交给权限能力，再把允许的命令交给 Sandbox。审批可由应用调用 Run 的等待接口，应用负责核对响应对应的操作。计划如何推进由 Agent 或工作流决定。

`capabilities/` 与 `loops/` 平级。能力可依赖通用契约，Run 内核和 Agent Loop 通过组合方接入能力。

## 使用

下面的例子可保存到仓库根目录，使用 `node --import tsx` 运行。它使用本机 Docker 和已经存在的 Linux 镜像 `alpine:3.20`，命令以参数数组传入。

```ts
import { Plan } from './src/capabilities/plan/plan.ts'
import { createPermissions } from './src/capabilities/permissions/permissions.ts'
import { createDockerSandbox } from './src/capabilities/sandbox/sandbox.ts'

const plan = new Plan()
plan.replace([{ step: '读取容器系统信息', status: 'in_progress' }])

const permissions = createPermissions<readonly string[]>({
  decide: args => args.length === 1 && args[0] === 'uname' ? 'allow' : 'deny',
})
const sandbox = createDockerSandbox({ image: 'alpine:3.20' })
const { signal } = new AbortController()
const result = await permissions.run(['uname'], signal, (args, signal) => sandbox.run(args, signal))

if (result.exitCode === 0) {
  plan.replace([{ step: '读取容器系统信息', status: 'completed' }])
}
console.log(plan.read(), result.stdout)
```

- **Plan** 在内存中保存一份计划。调用方决定它归哪个 Run、会话或项目。更新以整份计划为单位。
- **权限** 支持 `allow`、`deny`、`ask`。返回 `ask` 时，由调用方提供 `approve`。只有批准后才调用执行函数。调用方应传入稳定的操作数据，使审批和执行针对同一份参数。
- **Sandbox** 使用 Docker Linux 容器执行，禁用网络，不接入项目或宿主目录。返回退出码、标准输出和标准错误。使用调用方信任的本地镜像。
