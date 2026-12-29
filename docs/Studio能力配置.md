# Studio 能力组装与插件参数

两个入口均为真实运行时功能，不是演示界面。通过 Studio 命令中心搜索“能力组装”或“插件详情与参数”；在扩展列表也能直接打开某个插件的详情。

## Profile 能力组装

- `GET /api/profile/editor` 展示当前 Profile 实际 Bundle 解析结果，区别宿主行与会话行，列出安全开放且由真实 `RowMount.configSchema` 声明的布尔/数值参数。没有声明参数、未组装或未开放的基础组件仅说明状态，不生成假的控件。
- `POST /api/profile/editor` (`revision`, `row`, `patch`) 验证并预览，不修改文件。
- `PUT /api/profile/editor` 同上，明确 `confirm:true` 后保存并重建。只写指定行的 `compose` config override，不覆盖其他行、顺序或 profile 字段；修订摘要防止旧表单覆盖外部修改。配置继承入口项时显示“继承默认”，而非猜测实际默认值。
- 已知依赖如浏览器服务/浏览器工具、子 Agent/团队协作，要求先停用依赖者或启用提供者。内核构成和权限隔离策略不开放任意更改。
- 通过独立 `GET /api/profile` 仍可查看技术诊断；不要把 Bundle 行误称为独立安装插件。

## 插件自己的参数

插件作者可以在 `plugin.json` 里声明可选的 `configSchema`，例如：

```json
{
  "name": "example",
  "version": "1.0.0",
  "entry": "index.mjs",
  "permissions": { "tools": ["example_tool"] },
  "configSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "limit": { "type": "integer", "title": "结果上限", "default": 5, "minimum": 1, "maximum": 100 },
      "style": { "type": "string", "title": "展示方式", "enum": ["compact", "full"], "default": "compact" },
      "includeSummary": { "type": "boolean", "title": "附带摘要", "default": true }
    }
  }
}
```

`apply(ctx, api)` 读取冻结的 `api.config`。例如 `api.config.limit` 应实际进入工具执行逻辑。插件无 schema 时 `api.config` 为 `{}`；不会出现虚假的通用参数。

v1 只接受具有显式默认值的布尔、有限数值/安全整数、有界枚举。不接受自由文本、秘密、嵌套任意数据、未知关键字或未声明字段。凭据应由已有的安全配置机制处理；不能放在这个清单里。配置独立保存于 Profile 数据根 `plugin-config/<encoded-name>.json`，不修改安装包或其内容哈希。升级后不兼容的旧配置会显式报错，用户可预览并恢复声明默认值，不静默丢弃。

`GET /api/plugins/configuration` 返回已知插件声明与参数；`POST` 预览；`PUT` 接收同一 `name`, `revision`, `patch`（或显式 `reset:true`）以及 `confirm:true`。运行中的 Agent/子 Agent、后台作业、写请求、冻结状态阻止重建。候选实例必须成功加载目标插件及以前成功加载的插件，否则保持旧运行时、恢复原配置文件；冲突时不覆盖外部的新修改。对停用的插件仅保存配置，启用时生效。

重建保留已保存会话；当前 Profile 的运行组件重新装载，其他空闲会话再次打开时重建。进程内尚未触发的提醒可能丢失，界面明确提示。插件是可执行代码，任何插件自行产生的外部副作用不属于配置回滚保证范围。

## 仍未提供的能力

独立宿主的 `cwd`、home 和 Profile 名是启动参数。Supervisor 当前只负责 release 生命周期；不存在可在本页随意热切换工作目录/宿主的实际契约，因此不提供虚假的切换表单。独立工作区/实例管理需要另行设计实例生命期与隔离。能力编辑也不替代插件专属的复杂业务 UI，或将外置的工作方式判定重新变成内核的固定全局模型设置。
