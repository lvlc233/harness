/**
 * task-board 宿主插件：向 present 注册一个状态 owner。
 *
 * 状态 id 是 `plugin:task-board`，正好对应 UI 插件里 id 为 task-board 的行表面。
 * Agent 只要在回复里 present 这个状态，Studio 就会把该界面按 inline / focused /
 * ambient 的形态投影出来。插件卸载时 owner 随 fiber 撤回。
 */
export function apply(ctx) {
  ctx.effect(
    () => ctx.present.registerOwner({
      state: 'plugin:task-board',
      title: '任务工作台',
      forms: ['inline', 'focused'],
      lifetime: 'session',
      inspect: () => ({ hasContent: true, detail: '当前会话的任务、作业与子代理' }),
      ambient: () => '任务工作台可打开',
    }),
    'task-board: present owner',
  )
}
