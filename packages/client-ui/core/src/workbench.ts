import type { InspectorTab, ViewId } from './types'

/** 输入器的可用控件。 */
export interface ComposerControls {
  /** 附件上传：宿主级入口，任何模式都有。 */
  readonly attach: boolean
  /** 引用工作区文件的 @ 菜单：宿主级入口，任何模式都有。 */
  readonly mention: boolean
  /** 计划入口：只有含 tool-loop 阶段的模式允许进入计划。 */
  readonly plan: boolean
  /** 审批入口：等待批准/选择的提示只在工具面成立。 */
  readonly approvals: boolean
}

/** 顺序组织里的一个阶段在界面上的形状。 */
export interface WorkbenchPhase {
  /** 阶段 id；即顺序组织 `phases[].id`。 */
  readonly id: string
  /** 该阶段是否带工具面；工具面只出现在 tool-loop 阶段。 */
  readonly tools: boolean
}

/** 工作台上的快捷键；键位由宿主绑定，集合由投影决定。 */
export type WorkbenchShortcut =
  | 'palette'
  | 'newSession'
  | 'sidebar'
  | 'search'
  | 'settings'
  | 'latest'
  | 'stopRun'
  | 'inspectorTabs'

/**
 * 一套由模式契约投影出的工作台形状。
 *
 * 随模式变化的只有工具面相关部分：工具卡、审批、计划、任务/子代理、后台任务
 * 入口，以及主区形态（sequence 的阶段条）。文件、用量、扩展、预算、终端、
 * 附件上传与活动面板本身是宿主级入口，不因模式缺席。界面只读这份结果，不再
 * 各自维护入口集合；投影函数在 `apps/client/src/ui/workbench.ts` 里只有一处
 * 实现。
 */
export interface WorkbenchProjection {
  /** 来源模式 id，只用于展示；还没有模式（首屏未建会话且未选模式）时省略。 */
  readonly mode?: string
  /** 主区域可切换的视图，顺序即导航顺序。 */
  readonly views: readonly ViewId[]
  /** 活动面板的页签，顺序即展示顺序。 */
  readonly inspectorTabs: readonly InspectorTab[]
  /** 输入器可用控件。 */
  readonly composer: ComposerControls
  /** 成立的快捷键集合。 */
  readonly shortcuts: readonly WorkbenchShortcut[]
  /** 顺序组织的阶段；非顺序组织为空。 */
  readonly phases: readonly WorkbenchPhase[]
  /** 工具面是否存在：工具卡、审批、计划、任务与后台任务入口都由它决定。 */
  readonly tools: boolean
}
