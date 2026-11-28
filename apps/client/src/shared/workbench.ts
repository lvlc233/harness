import type { CreateWorkbench, WorkbenchInstance } from '../contract/workbench'

export {
  defaultWorkbenchDefinition,
  projectWorkbenchDefinition,
  WORKBENCH_DEFINITIONS,
} from '../contract/workbench'
export type { WorkbenchDefinition, WorkbenchInstance } from '../contract/workbench'

const selectionKey = 'harness.selected-workbench'

export function getSelectedWorkbenchId() {
  return localStorage.getItem(selectionKey)
}

export function setSelectedWorkbenchId(id: string | null) {
  if (id) localStorage.setItem(selectionKey, id)
  else localStorage.removeItem(selectionKey)
}

export function listWorkbenches(_signal?: AbortSignal): Promise<WorkbenchInstance[]> {
  // 当前后端没有 workbench 实例存储；返回空列表，页面回落到默认工作台布局。
  return Promise.resolve([])
}

export function createWorkbench(_input: CreateWorkbench, _signal?: AbortSignal): Promise<WorkbenchInstance> {
  return Promise.reject(new Error('当前后端未接入：工作台实例。'))
}
