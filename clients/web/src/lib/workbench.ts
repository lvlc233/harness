import type { CreateWorkbench, WorkbenchInstance } from '../../../../src/domain/workbench'
import { request } from './harness-runtime'

export {
  defaultWorkbenchDefinition,
  projectWorkbenchDefinition,
  WORKBENCH_DEFINITIONS,
} from '../../../../src/domain/workbench'
export type { WorkbenchDefinition, WorkbenchInstance } from '../../../../src/domain/workbench'

const selectionKey = 'harness.selected-workbench'

export function getSelectedWorkbenchId() {
  return localStorage.getItem(selectionKey)
}

export function setSelectedWorkbenchId(id: string | null) {
  if (id) localStorage.setItem(selectionKey, id)
  else localStorage.removeItem(selectionKey)
}

export function listWorkbenches(signal?: AbortSignal) {
  return request<WorkbenchInstance[]>('/workbenches', { signal })
}

export function createWorkbench(input: CreateWorkbench, signal?: AbortSignal) {
  return request<WorkbenchInstance>('/workbenches', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
    signal,
  })
}
