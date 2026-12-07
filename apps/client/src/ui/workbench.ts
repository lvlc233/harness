import type { InspectorTab, ModeContract, ModeOrganization, ViewId } from '@new-harness/client-ui-core/types'
import type {
  WorkbenchPhase,
  WorkbenchProjection,
  WorkbenchShortcut,
} from '@new-harness/client-ui-core/workbench'

/**
 * 把组织方式读成界面上的阶段。
 *
 * 只有 sequence 有阶段条；single / tool-loop 没有阶段。阶段是否带工具面由阶段
 * 自己的组织方式决定：工具面只出现在 tool-loop 阶段。
 *
 * @param organization - 模式的组织方式。
 * @returns 阶段列表；非顺序组织为空数组。
 */
function phasesOf(organization: ModeOrganization): WorkbenchPhase[] {
  if (organization.kind !== 'sequence') return []
  return organization.phases.map((phase) => ({
    id: phase.id,
    tools: phase.organization.kind === 'tool-loop',
  }))
}

/**
 * 模式里是否存在工具循环阶段。
 *
 * single 不声明工具面；tool-loop 本身就是工具循环；sequence 取各阶段。
 *
 * @param organization - 模式的组织方式。
 * @returns 存在工具循环阶段时为 true。
 */
function hasToolLoop(organization: ModeOrganization): boolean {
  if (organization.kind === 'sequence') {
    return organization.phases.some((phase) => phase.organization.kind === 'tool-loop')
  }
  return organization.kind === 'tool-loop'
}

/**
 * 把一份模式契约投影成工作台形状。
 *
 * 规则只从组织方式推导，不看模式 id，也不做能力表到控件的映射：
 * - 文件、用量、扩展、附件、活动面板这些宿主级入口对任何模式都在，与模式无关；
 * - `single`（含序列里的 single 阶段）没有工具面：没有工具卡、审批、计划、
 *   任务与后台任务入口，活动面板里也没有变更、子代理页签；
 * - `tool-loop` 保持今天的工作台形态；
 * - `sequence` 除工具面外还给出阶段条，按声明顺序列出各阶段及每阶段是否带工具。
 *
 * 工具面按“会话里存在工具循环阶段”成立：宿主没有把“当前阶段”报给浏览器，
 * 界面不假装知道此刻在哪个阶段；阶段条只标出哪些阶段带工具。
 *
 * 传入 undefined 表示还没有模式（首屏未建会话且未选模式）：装配中性工作台，
 * 宿主级入口照常在，工具面与阶段条为空，不猜某个默认模式。
 *
 * @param mode - 服务端返回的模式契约（`GET /api/modes/:id` 的 `mode`）；首屏未选模式时为 undefined。
 * @returns 该模式应有的工作台形状。
 */
export function projectWorkbench(mode: ModeContract | undefined): WorkbenchProjection {
  const tools = mode !== undefined && hasToolLoop(mode.organization)

  // 顺序与左栏今天的顺序一致：会话、文件、任务、用量、扩展。
  const views: ViewId[] = ['chat', 'files']
  if (tools) views.push('tasks')
  views.push('insights', 'extensions')

  // 活动面板的页签顺序与今天的页签条一致；变更与子代理只属于工具面。
  const inspectorTabs: InspectorTab[] = ['activity', 'trace', 'files']
  if (tools) inspectorTabs.push('changes')
  inspectorTabs.push('context')
  if (tools) inspectorTabs.push('subagents')

  const shortcuts: WorkbenchShortcut[] = [
    'palette',
    'newSession',
    'sidebar',
    'search',
    'settings',
    'latest',
    'stopRun',
  ]
  // Alt+1..4 切活动面板页签；面板本身对任何模式都在。
  shortcuts.push('inspectorTabs')

  return {
    ...(mode === undefined ? {} : { mode: mode.id }),
    views,
    inspectorTabs,
    composer: {
      attach: true,
      // @ 引用把路径写进消息，要靠工具读内容；single 模式只有路径没有内容，不再提供。
      mention: tools,
      plan: tools,
      approvals: tools,
    },
    shortcuts,
    phases: mode === undefined ? [] : phasesOf(mode.organization),
    tools,
  }
}
