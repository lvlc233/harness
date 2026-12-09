/**
 * 设置 → 模式面板的状态机：列表、当前模式、草稿、校验问题与忙碌态。
 *
 * 纯 reducer，不碰 DOM 也不发请求；容器只负责把 `listModes` / `readMode` /
 * `validateMode` / `saveMode` / `deleteMode` 的结果翻译成 action。草稿的序列化与
 * 本地结构检查来自 `@new-harness/client-ui-core/mode-draft`，服务端校验仍是权威。
 *
 * @module @new-harness/client-ui-settings/mode-view
 */

import { analyzeModeDraft, serializeModeDraft } from '@new-harness/client-ui-core/mode-draft'
import type { ModeDraft } from '@new-harness/client-ui-core/mode-draft'
import type {
  ModeDetail,
  ModeIssue,
  ModeSummary,
  ModeValidation,
} from '@new-harness/client-ui-core/types'

/** 模式面板状态。 */
export interface ModePanelState {
  /** `GET /api/modes` 的列表。 */
  readonly list: readonly ModeSummary[]
  /** 当前打开的模式 id；新建/副本草稿没有 id 时省略。 */
  readonly selectedId?: string
  /** 编辑中的草稿；还没加载时为 undefined。 */
  readonly draft?: ModeDraft
  /** 当前模式是否内置；内置只读，只能另存副本。 */
  readonly builtin: boolean
  /**
   * 未保存改动的基线：服务端模式本体归一化后的文本。
   *
   * 不能直接用 `detail.content`：服务端文件排版（如简单组织方式写成字符串）与
   * 客户端序列化不必逐字相同，拿原文比会立刻显示假 dirty。
   */
  readonly baseline: string
  /** 草稿没有对应的磁盘文件（新建或副本）。 */
  readonly creating: boolean
  /** 当前展示的校验问题；空数组表示没有。 */
  readonly issues: readonly ModeIssue[]
  /** 最近一次请求失败的原因。 */
  readonly error?: string
  /** 有请求在飞。 */
  readonly busy: boolean
}

/** 初始状态；面板挂载即开始读列表，所以初始就是忙碌态。 */
export const INITIAL_MODE_PANEL_STATE: ModePanelState = Object.freeze({
  list: [],
  builtin: false,
  baseline: '',
  creating: false,
  issues: [],
  busy: true,
})

/** 面板动作。 */
export type ModePanelAction =
  | { type: 'listed'; list: readonly ModeSummary[] }
  | { type: 'selected'; id: string }
  | { type: 'loaded'; detail: ModeDetail; draft: ModeDraft }
  | { type: 'new'; draft: ModeDraft }
  | { type: 'copy'; draft: ModeDraft }
  | { type: 'edited'; draft: ModeDraft }
  | { type: 'checked'; issues: readonly ModeIssue[] }
  | { type: 'validated'; validation: ModeValidation }
  | { type: 'saved'; detail: ModeDetail; draft: ModeDraft }
  | {
    type: 'saved-unread'
    id: string
    description?: string
    draft: ModeDraft
  }
  | { type: 'deleted'; id: string }
  | { type: 'failed'; error: string }
  | { type: 'busy'; busy: boolean }

/**
 * 用本地结构检查刷新问题列表。
 * @param draft - 草稿。
 * @returns 问题列表。
 */
function localIssues(draft: ModeDraft): readonly ModeIssue[] {
  return analyzeModeDraft(draft).issues
}

/**
 * 把详情摘要放回列表：同 id 替换，新 id 排到末尾。
 * @param list - 旧列表。
 * @param detail - 刚保存/读取的详情。
 * @returns 新列表。
 */
function mergeSummary(list: readonly ModeSummary[], detail: ModeDetail): readonly ModeSummary[] {
  const existing = list.find((entry) => entry.id === detail.id)
  const summary: ModeSummary = {
    id: detail.id,
    ...(detail.description === undefined ? {} : { description: detail.description }),
    builtin: detail.builtin,
    // 保存详情不带路由候选；同名行已有的 routable 是宿主事实，保留；新行等列表重读。
    ...(existing?.routable === undefined ? {} : { routable: existing.routable }),
  }
  return existing === undefined ? [...list, summary] : list.map((entry) => entry.id === detail.id ? summary : entry)
}

/**
 * 用 id 与说明拼一条列表摘要。
 * @param id - 模式 id。
 * @param description - 说明；空白时不写。
 * @returns 摘要。
 */
function summaryOf(id: string, description?: string): ModeSummary {
  const clean = description?.trim() ?? ''
  return { id, ...(clean === '' ? {} : { description: clean }), builtin: false }
}

/**
 * 模式面板 reducer。
 * @param state - 当前状态。
 * @param action - 动作。
 * @returns 新状态。
 */
export function modePanelReducer(state: ModePanelState, action: ModePanelAction): ModePanelState {
  switch (action.type) {
    case 'listed':
      return { ...state, list: action.list, busy: false, error: undefined }
    case 'selected':
      return {
        ...state,
        selectedId: action.id,
        draft: undefined,
        builtin: false,
        baseline: '',
        creating: false,
        issues: [],
        error: undefined,
        busy: true,
      }
    case 'loaded':
      return {
        ...state,
        selectedId: action.detail.id,
        draft: action.draft,
        builtin: action.detail.builtin,
        baseline: serializeModeDraft(action.draft),
        creating: false,
        issues: localIssues(action.draft),
        error: undefined,
        busy: false,
      }
    case 'new':
      return {
        ...state,
        selectedId: undefined,
        draft: action.draft,
        builtin: false,
        // 新草稿还没有落盘：基线取刚创建时的归一化文本，第一次编辑才显示未保存改动。
        baseline: serializeModeDraft(action.draft),
        creating: true,
        issues: localIssues(action.draft),
        error: undefined,
        busy: false,
      }
    case 'copy':
      return {
        ...state,
        selectedId: undefined,
        draft: action.draft,
        builtin: false,
        baseline: serializeModeDraft(action.draft),
        creating: true,
        issues: localIssues(action.draft),
        error: undefined,
        busy: false,
      }
    case 'edited':
      return {
        ...state,
        draft: action.draft,
        issues: localIssues(action.draft),
        error: undefined,
      }
    case 'checked':
      return { ...state, issues: action.issues, busy: false }
    case 'validated':
      return action.validation.ok
        ? { ...state, issues: [], busy: false }
        : { ...state, issues: action.validation.issues, busy: false }
    case 'saved':
      return {
        ...state,
        list: mergeSummary(state.list, action.detail),
        selectedId: action.detail.id,
        draft: action.draft,
        builtin: action.detail.builtin,
        baseline: serializeModeDraft(action.draft),
        creating: false,
        issues: localIssues(action.draft),
        error: undefined,
        busy: false,
      }
    case 'saved-unread':
      // 保存请求已成功、但重新读取失败：文件已经落盘，不能用 failed 冒充失败。
      // 基线取提交草稿的归一化文本；重新打开会以服务端内容为准。
      return {
        ...state,
        list: state.list.some((entry) => entry.id === action.id)
          ? state.list.map((entry) => entry.id === action.id
            ? summaryOf(action.id, action.description)
            : entry)
          : [...state.list, summaryOf(action.id, action.description)],
        selectedId: action.id,
        builtin: false,
        baseline: serializeModeDraft(action.draft),
        creating: false,
        issues: localIssues(action.draft),
        error: undefined,
        busy: false,
      }
    case 'deleted':
      return {
        ...INITIAL_MODE_PANEL_STATE,
        list: state.list.filter((entry) => entry.id !== action.id),
      }
    case 'failed':
      return { ...state, error: action.error, busy: false }
    case 'busy':
      return { ...state, busy: action.busy }
    default:
      return state
  }
}

/**
 * 草稿是否相对基线有未保存改动。
 * @param state - 面板状态。
 * @returns 有改动时为 true。
 */
export function modeDraftDirty(state: ModePanelState): boolean {
  if (state.draft === undefined) return false
  return serializeModeDraft(state.draft) !== state.baseline
}

/**
 * 是否允许发起保存：没有请求在飞、不是内置、草稿可用，且本地/服务端都没有问题。
 * @param state - 面板状态。
 * @returns 允许保存时为 true。
 */
export function canSaveModeDraft(state: ModePanelState): boolean {
  if (state.busy || state.builtin || state.draft === undefined) return false
  if (state.issues.length > 0) return false
  return analyzeModeDraft(state.draft).issues.length === 0
}

/**
 * 给另存副本挑一个未被占用的 id。
 * @param base - 原模式 id。
 * @param list - 现有模式列表。
 * @returns 新 id。
 */
export function suggestCopyId(base: string, list: readonly ModeSummary[]): string {
  const stem = base.trim() === '' ? 'custom-mode' : `${base.replace(/-copy(-\d+)?$/, '')}-copy`
  const used = new Set(list.map((entry) => entry.id))
  if (!used.has(stem)) return stem
  let index = 2
  while (used.has(`${stem}-${index}`)) index += 1
  return `${stem}-${index}`
}
