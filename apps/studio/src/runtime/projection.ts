import type { ChatItem, SessionStatus } from '@new-harness/client-ui-core/types'
import { openablePathOf } from '../conversation/tools'

/** 文件投影使用的表面 id；与内容表面注册表里的 `files` 一致。 */
export const FILE_SURFACE_ID = 'files'

/** 运行结束后文件面板继续保留的时长。 */
export const RUN_CLOSE_DELAY_MS = 2_000

/** 当前打开的表面：只保留投影判断需要的最小形状。 */
export interface OpenSurface {
  readonly id: string
  readonly params: Readonly<Record<string, unknown>>
}

/** 运行投影的状态：上一轮投影留下的判断依据。 */
export interface ProjectionState {
  /** 正在跟随的会话。 */
  readonly sessionId?: string
  /** 正在跟随的运行。 */
  readonly runId?: string
  /** 已经扫描到的消息条数；之前的消息属于历史，不触发投影。 */
  readonly seen: number
  /** 运行结束的时间。 */
  readonly endedAt?: number
  /** 计划自动收起的时间；钉住或手动打开时不存在。 */
  readonly closeAt?: number
  /** 面板是否被钉住。 */
  readonly pinned: boolean
  /** 面板由谁打开：运行触发，还是用户自己打开。 */
  readonly origin?: 'run' | 'manual'
  /** 投影打开的文件路径。 */
  readonly path?: string
}

/** 一次会话快照：run 事件归约出来的消息、状态与当前表面。 */
export interface ProjectionInput {
  readonly sessionId: string
  /** 当前 run id；草稿/没有运行记录的会话没有。 */
  readonly runId?: string
  readonly status: SessionStatus
  /** 会话消息（run 事件序列归约后的 items）。 */
  readonly messages: readonly ChatItem[]
  /** 当前打开的表面；没有时为 null。 */
  readonly surface: OpenSurface | null
  readonly now: number
}

/** 投影动作：打开、关闭、复用当前表面，或什么都不做。 */
export type ProjectionAction =
  | { readonly kind: 'open'; readonly surface: OpenSurface }
  | { readonly kind: 'close' }
  | { readonly kind: 'reuse' }
  | { readonly kind: 'none' }

/** 投影结果：下一份状态与要执行的界面动作。 */
export interface ProjectionResult {
  readonly state: ProjectionState
  readonly action: ProjectionAction
}

/** 投影的初始状态；表面为空、没有跟随任何运行。 */
export const INITIAL_PROJECTION: ProjectionState = { seen: 0, pinned: false }

/**
 * 取表面参数里的文件路径。
 * @param surface - 当前打开的表面。
 * @returns 工作区路径；不是文件面或没有路径时 undefined。
 */
function surfacePathOf(surface: OpenSurface | null): string | undefined {
  if (surface === null || surface.id !== FILE_SURFACE_ID) return undefined
  const path = surface.params.path
  return typeof path === 'string' && path !== '' ? path : undefined
}

/**
 * 从消息区间里取最后一个文件类工具调用指向的路径。
 *
 * 文件类工具的判定复用工具卡的 `openablePathOf`：`read_file`、`write_file`
 * 与编辑类工具带路径参数，`list_dir`/`find_files`/`search_text` 不算。
 * @param messages - 会话消息。
 * @param from - 起始下标（含）。
 * @returns 工作区路径；区间内没有文件类调用时 undefined。
 */
function lastFilePath(messages: readonly ChatItem[], from: number): string | undefined {
  let path: string | undefined
  for (let index = from; index < messages.length; index += 1) {
    const item = messages[index]
    if (item.kind !== 'tool') continue
    const candidate = openablePathOf(item)
    if (candidate !== undefined) path = candidate
  }
  return path
}

/** 清掉与当前表面无关的来源与收起计划。 */
function clearSurface(state: ProjectionState): ProjectionState {
  return { ...state, pinned: false, origin: undefined, path: undefined, closeAt: undefined }
}

/**
 * 把一次会话快照投影成表面动作。
 *
 * 规则只有四条：运行中出现文件类工具调用就打开 `files` 并带上路径；运行结束
 * 后 2 秒收起；钉住的面板不收起、同类触发直接复用；用户手动打开的面板不接管、
 * 不自动收起。函数只读输入、返回新状态与动作，计时与渲染由调用方执行。
 * @param state - 上一轮投影状态。
 * @param input - 会话快照与当前表面。
 * @returns 下一份状态与要执行的动作。
 */
export function projectSurface(state: ProjectionState, input: ProjectionInput): ProjectionResult {
  let next = state

  // 换会话：上一个会话由运行打开的面板不跟着进新会话。
  if (next.sessionId !== input.sessionId) {
    const closesRunSurface = next.origin === 'run'
    next = {
      ...clearSurface(next),
      sessionId: input.sessionId,
      runId: undefined,
      seen: input.messages.length,
      endedAt: undefined,
    }
    if (closesRunSurface && input.surface !== null && input.surface.id === FILE_SURFACE_ID) {
      return { state: next, action: { kind: 'close' } }
    }
  }

  // 表面来源：投影没记过路径的文件面就是用户手动打开的。
  if (input.surface === null) {
    next = clearSurface(next)
  } else if (input.surface.id === FILE_SURFACE_ID) {
    if (next.path === undefined) {
      next = { ...next, origin: 'manual', path: surfacePathOf(input.surface) }
    }
  } else {
    next = clearSurface(next)
  }

  // 没有运行记录：不投影，用户打开的表面原样保留。
  if (input.runId === undefined) {
    return {
      state: { ...next, runId: undefined, seen: input.messages.length, endedAt: undefined, closeAt: undefined },
      action: { kind: 'none' },
    }
  }

  // 新的一轮：只看这一刻之后的消息。
  if (next.runId !== input.runId) {
    next = {
      ...next,
      runId: input.runId,
      seen: input.messages.length,
      endedAt: undefined,
    }
  }

  const running = input.status === 'running' || input.status === 'waiting'
  if (running) {
    const from = Math.min(next.seen, input.messages.length)
    const path = lastFilePath(input.messages, from)
    next = { ...next, seen: input.messages.length }
    if (path !== undefined) {
      // 钉住与手动打开的面板都由用户掌控：同类触发只复用，不重开。
      if (next.pinned || next.origin === 'manual') {
        return { state: next, action: { kind: 'reuse' } }
      }
      const fileSurfaceOpen = input.surface !== null && input.surface.id === FILE_SURFACE_ID
      if (fileSurfaceOpen && next.path === path) {
        return { state: next, action: { kind: 'reuse' } }
      }
      if (input.surface === null || (fileSurfaceOpen && next.origin === 'run')) {
        return {
          state: { ...next, origin: 'run', path, closeAt: undefined },
          action: { kind: 'open', surface: { id: FILE_SURFACE_ID, params: { path } } },
        }
      }
      return { state: next, action: { kind: 'reuse' } }
    }
  } else if (next.endedAt === undefined) {
    next = { ...next, endedAt: input.now }
    if (next.origin === 'run' && !next.pinned) {
      next = { ...next, closeAt: input.now + RUN_CLOSE_DELAY_MS }
    }
  }

  if (next.closeAt !== undefined && input.now >= next.closeAt) {
    return { state: { ...clearSurface(next), endedAt: undefined }, action: { kind: 'close' } }
  }
  return { state: next, action: { kind: 'none' } }
}

/**
 * 切换钉住状态。
 *
 * 钉住时撤销待执行的收起计划；取消钉住时，若运行已经结束就重新按结束时间排
 * 一次收起（已过期时下一次投影立即收起）。
 * @param state - 当前投影状态。
 * @param pinned - 目标钉住状态。
 * @param now - 当前时间。
 * @returns 下一份状态。
 */
export function setPinned(state: ProjectionState, pinned: boolean, now: number): ProjectionState {
  if (pinned) return { ...state, pinned: true, closeAt: undefined }
  const closeAt = state.origin === 'run' && state.endedAt !== undefined
    ? Math.max(now, state.endedAt + RUN_CLOSE_DELAY_MS)
    : undefined
  return { ...state, pinned: false, closeAt }
}
