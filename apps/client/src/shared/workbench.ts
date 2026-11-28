import type { ViewId } from './types'

/** 工作台定义的稳定标识与视图布局。 */
export interface WorkbenchDefinition {
  /** 定义标识；`WORKBENCH_DEFINITIONS` 的键。 */
  readonly id: string
  /** 下拉里显示的名字。 */
  readonly name: string
  /** 主区域固定显示的视图。 */
  readonly main: ViewId
  /** 右侧面板内容；`inspector` 为活动面板。 */
  readonly side: 'files' | 'inspector'
  /** 底部面板；`terminal` 时显示终端。 */
  readonly bottom: 'terminal' | 'none'
}

/** 一个已创建的工作台实例绑定。 */
export interface WorkbenchInstance {
  /** 实例标识。 */
  readonly id: string
  /** 引用的定义。 */
  readonly definitionId: string
  /** 绑定的工作区。 */
  readonly workspaceId: string
  /** 实例名。 */
  readonly name: string
}

/** 创建实例时提交的绑定。 */
export interface CreateWorkbench {
  /** 引用的定义。 */
  readonly definitionId: string
  /** 绑定的工作区。 */
  readonly workspaceId: string
  /** 实例名。 */
  readonly name: string
}

/** 项目工作台：聊天主区 + 活动面板 + 终端。 */
export const projectWorkbenchDefinition: WorkbenchDefinition = {
  id: 'project',
  name: '项目工作台',
  main: 'chat',
  side: 'inspector',
  bottom: 'terminal',
}

/** 默认工作台：聊天主区 + 活动面板，无底部终端。 */
export const defaultWorkbenchDefinition: WorkbenchDefinition = {
  id: 'default',
  name: '默认工作台',
  main: 'chat',
  side: 'inspector',
  bottom: 'none',
}

/** 全部内置定义，按 id 索引。 */
export const WORKBENCH_DEFINITIONS: Record<string, WorkbenchDefinition> = {
  [projectWorkbenchDefinition.id]: projectWorkbenchDefinition,
  [defaultWorkbenchDefinition.id]: defaultWorkbenchDefinition,
}

const selectionKey = 'harness.selected-workbench'

export function getSelectedWorkbenchId() {
  return localStorage.getItem(selectionKey)
}

export function setSelectedWorkbenchId(id: string | null) {
  if (id) localStorage.setItem(selectionKey, id)
  else localStorage.removeItem(selectionKey)
}

export function listWorkbenches(_signal?: AbortSignal): Promise<WorkbenchInstance[]> {
  // 当前后端没有 workbench 实例存储：确实没有任何实例，页面回落到默认布局。
  return Promise.resolve([])
}

export function createWorkbench(_input: CreateWorkbench, _signal?: AbortSignal): Promise<WorkbenchInstance> {
  // 建实例是后端能力，当前 /api 没有对应路由；明确报错，不假建。
  return Promise.reject(new Error('当前后端未接入：工作台实例。'))
}
