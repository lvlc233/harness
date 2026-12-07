import { useEffect, useMemo, useRef, useState } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { listHarnessSessions, readMode } from '@new-harness/client-ui-core/harness-runtime'
import type { ModeContract } from '@new-harness/client-ui-core/types'
import type { WorkbenchProjection } from '@new-harness/client-ui-core/workbench'
import { projectWorkbench } from './workbench'

/** 工作台投影的读取状态。 */
export interface WorkbenchState {
  /** 当前工作台投影；正在读当前模式的契约时省略。 */
  readonly projection?: WorkbenchProjection
  /** 读取失败的原因；有值时界面必须显示它，不能继续装配工作台。 */
  readonly error?: string
}

/**
 * 把未知错误转成可显示文本。
 * @param error - 捕获到的错误。
 * @returns 错误消息或字符串化结果。
 */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 按当前会话（或首屏草稿）的模式读契约，并投影出整套工作台。
 *
 * 事实来源只有服务端：会话只带 mode id，契约按 id 走 `GET /api/modes/:id`。
 * 取不到契约时返回 error，由界面显式显示，不回落任何默认模式。会话头没记
 * mode（页面内刚建的会话在本地还没有这个字段）时，按 id 去 `/api/sessions`
 * 补读一次真实会话头；补读不到才算错误。切换会话时结果按 id 分别缓存，旧
 * 请求不会覆盖当前会话的投影。
 *
 * @returns 当前投影，或读取失败原因。
 */
export function useWorkbench(): WorkbenchState {
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const draftMode = useUIStore((state) => state.draftMode)
  const modes = useUIStore((state) => state.modes)

  const [contracts, setContracts] = useState<ReadonlyMap<string, ModeContract>>(() => new Map())
  const [contractErrors, setContractErrors] = useState<ReadonlyMap<string, string>>(() => new Map())
  const [sessionModes, setSessionModes] = useState<ReadonlyMap<string, string>>(() => new Map())
  const [sessionModeErrors, setSessionModeErrors] = useState<ReadonlyMap<string, string>>(() => new Map())
  const pendingContracts = useRef(new Set<string>())
  const pendingProjects = useRef(new Set<string>())

  const session = sessions.find((entry) => entry.id === activeSessionId)
  // 首屏还没有会话：只有显式选过模式才按那个模式投影，否则是“还没有模式”。
  const modeId = session !== undefined
    ? session.mode ?? sessionModes.get(session.id)
    : (draftMode === '' ? undefined : draftMode)

  // 会话头没记 mode 时补读一次 `/api/sessions`：服务端在创建会话时就写了 mode，
  // 页面内新建的会话只是本地对象还没带上它。
  useEffect(() => {
    const unresolved = sessions.filter((entry) =>
      entry.mode === undefined && !sessionModes.has(entry.id) && !sessionModeErrors.has(entry.id))
    const projectIds = new Set(unresolved.map((entry) => entry.projectId))
    for (const projectId of projectIds) {
      if (pendingProjects.current.has(projectId)) continue
      pendingProjects.current.add(projectId)
      void listHarnessSessions(projectId).then(
        (summaries) => {
          const modesById = new Map(summaries.map((row) => [row.id, row.mode]))
          setSessionModes((current) => {
            const next = new Map(current)
            for (const entry of unresolved) {
              const mode = modesById.get(entry.id)
              if (mode !== undefined) next.set(entry.id, mode)
            }
            return next
          })
          setSessionModeErrors((current) => {
            const next = new Map(current)
            for (const entry of unresolved) {
              if (modesById.get(entry.id) === undefined) {
                next.set(entry.id, `会话 ${entry.id} 没有记录模式，无法投影工作台。`)
              }
            }
            return next
          })
        },
        (error: unknown) => {
          setSessionModeErrors((current) => {
            const next = new Map(current)
            for (const entry of unresolved) next.set(entry.id, errorText(error))
            return next
          })
        },
      ).finally(() => {
        pendingProjects.current.delete(projectId)
      })
    }
  }, [sessions, sessionModes, sessionModeErrors])

  // 会话列表、模式列表里出现过的模式都预读契约：切会话、选模式时布局直接成立，
  // 不会先闪一次“还没有模式”的形状。
  useEffect(() => {
    const ids = new Set<string>()
    for (const mode of modes) ids.add(mode.id)
    for (const entry of sessions) {
      if (entry.mode !== undefined) ids.add(entry.mode)
    }
    for (const mode of sessionModes.values()) ids.add(mode)
    if (modeId !== undefined) ids.add(modeId)
    for (const id of ids) {
      if (contracts.has(id) || contractErrors.has(id) || pendingContracts.current.has(id)) continue
      pendingContracts.current.add(id)
      void readMode(id).then(
        (detail) => {
          setContracts((current) => new Map(current).set(id, detail))
        },
        (error: unknown) => {
          setContractErrors((current) => new Map(current).set(id, errorText(error)))
        },
      ).finally(() => {
        pendingContracts.current.delete(id)
      })
    }
  }, [modes, sessions, sessionModes, modeId, contracts, contractErrors])

  const error = session !== undefined
    ? (session.mode === undefined ? sessionModeErrors.get(session.id) : contractErrors.get(session.mode))
    : modeId === undefined ? undefined : contractErrors.get(modeId)
  const contract = modeId === undefined ? undefined : contracts.get(modeId)
  const loading = error === undefined && modeId !== undefined && contract === undefined

  const projection = useMemo(
    () => (loading || error !== undefined ? undefined : projectWorkbench(contract)),
    [loading, error, contract],
  )

  return { projection, error }
}
