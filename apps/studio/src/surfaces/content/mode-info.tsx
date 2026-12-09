import { useCallback, useEffect, useState } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import {
  listModes,
  readMode,
  request,
  readHarnessSessionHeader,
  setSessionPin,
} from '@new-harness/client-ui-core/harness-runtime'
import type { ModeDetail, ModeSummary } from '@new-harness/client-ui-core/types'
import { useSurfaces, type SurfaceRenderProps } from '../../runtime/surfaces'
import { switchToMode, followAutomaticMode } from '../../runtime/router'
import { hasToolLoop, phasesOf } from '../../runtime/mode'
import { modeDisplayName } from '../../conversation/mode-name'
import {
  Action,
  Empty,
  Failure,
  KeyValues,
  Loading,
  Section,
  errorText,
  useAsync,
  type HostStatusPayload,
  type KeyValueRow,
} from './shared'

/**
 * 已知模式的一句话行为。
 *
 * 内置模式的文件说明是英文技术描述；对话面已经按人话解释过同一件事，核对卡
 * 沿用同一句话。自定义模式没有固定语义，回落到契约 description。
 */
const BEHAVIORS: Record<string, string> = {
  chat: '直接回答，不调用工具。',
  react: '边做边用工具，直到任务完成。',
  'plan-execute': '先给出计划，再按计划执行。',
  debate: '先立正反方，再给出裁决。',
}

/**
 * 把「是否存在工具循环」写成能力行的人话。
 * @param detail - 模式契约。
 * @returns 工具习惯的那一行。
 */
function toolsText(detail: ModeDetail): string {
  return hasToolLoop(detail.organization) ? '可以调用工具' : '不能调用工具'
}

/**
 * 把组织方式里的计划语义写成能力行的人话。
 * @param detail - 模式契约。
 * @returns 计划习惯的那一行。
 */
function planText(detail: ModeDetail): string {
  return detail.organization.kind === 'sequence' ? '先给计划，再执行' : '不单独安排计划阶段'
}

/**
 * 把附件可用性写成能力行的人话：工具循环能读文件，或契约显式声明 attachments。
 * @param detail - 模式契约。
 * @returns 附件习惯的那一行。
 */
function attachmentsText(detail: ModeDetail): string {
  return hasToolLoop(detail.organization) || detail.capabilities.attachments !== undefined
    ? '可以带附件'
    : '不能带附件'
}

/**
 * 把组织方式写成人话；顺序组织没有单独的阶段列表。
 * @param detail - 模式契约。
 * @returns 一句说明。
 */
function organizationText(detail: ModeDetail): string {
  const organization = detail.organization
  if (organization.kind === 'sequence') return `按顺序走完 ${organization.phases.length} 个阶段。`
  if (organization.kind === 'tool-loop') return '反复推理并调用工具，直到不再需要工具。'
  return '一次推理给出回答，不进入工具循环。'
}

/** 阶段自己的组织方式；核对卡只显示「单次推理 / 工具循环」。 */
function phaseKindText(tools: boolean): string {
  return tools ? '工具循环' : '单次推理'
}

/**
 * 把 `<home>/modes/<id>.md` 拼出来展示；home 缺失时返回 undefined，不拼一条假
 * 路径。Windows 路径按原分隔符保留，便于直接复制到资源管理器。
 * @param home - 宿主 `/api/status` 报告的 home。
 * @param id - 模式 id。
 * @returns 文件路径；home 为空时 undefined。
 */
function modeFilePath(home: string | undefined, id: string): string | undefined {
  if (home === undefined || home.trim() === '') return undefined
  const base = home.replace(/[\\/]+$/, '')
  const separator = base.includes('\\') ? '\\' : '/'
  return `${base}${separator}modes${separator}${id}.md`
}

/** 一次模式详情的读取状态。 */
interface DetailState {
  readonly detail?: ModeDetail
  readonly error?: string
  readonly loading: boolean
  readonly reload: () => void
}

/**
 * 按会话当前模式读一次契约详情。
 *
 * 不复用运行时的契约缓存：核对卡要显示 builtin 来源并保证切换模式后立即反映，
 * 所以按 modeId 重新读一次；失败原样保留服务端消息。
 * @param modeId - 会话记录的模式 id；undefined 表示没有可读目标。
 * @returns 详情、错误、加载状态与重读入口。
 */
function useModeDetail(modeId: string | undefined): DetailState {
  const [state, setState] = useState<{ detail?: ModeDetail; error?: string; loading: boolean }>({
    loading: modeId !== undefined,
  })
  const [nonce, setNonce] = useState(0)
  const reload = useCallback(() => setNonce((value) => value + 1), [])

  useEffect(() => {
    if (modeId === undefined) {
      setState({ loading: false })
      return
    }
    const controller = new AbortController()
    let alive = true
    setState({ loading: true })
    void readMode(modeId, controller.signal).then(
      (detail) => {
        if (!alive) return
        setState({ detail, loading: false })
      },
      (error: unknown) => {
        if (!alive || controller.signal.aborted) return
        setState({ error: errorText(error), loading: false })
      },
    )
    return () => {
      alive = false
      controller.abort()
    }
  }, [modeId, nonce])

  return { ...state, reload }
}

/**
 * 「当前方式」表面：核对当前会话正在用的运行方式，默认不常驻。
 *
 * 只由路由（inspect-mode）、命令中心或切换提示打开；内容全部来自会话的 mode
 * 与 `/api/modes/:id` 契约，不在界面上猜测模式 id 的含义。没有会话时最多写到
 * 「第一条消息会由系统选择方式」，不伪造一个默认模式。
 */
export function ModeInfoSurface({ close }: SurfaceRenderProps) {
  const surfaces = useSurfaces()
  const hasSession = useUIStore((state) => state.sessions.some((entry) => entry.id === state.activeSessionId))
  const modeId = useUIStore(
    (state) => state.sessions.find((entry) => entry.id === state.activeSessionId)?.mode,
  )
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const pushToast = useUIStore((state) => state.pushToast)
  const detailState = useModeDetail(hasSession ? modeId : undefined)
  const status = useAsync((signal) => request<HostStatusPayload>('/status', { signal }))
  const modes = useAsync<readonly ModeSummary[]>((signal) => listModes(signal))
  // 策略与固定方式是会话头事实：每次打开核对卡都重读，不拿本地缓存的默认值顶替。
  const header = useAsync(async () => await readHarnessSessionHeader())
  const [switching, setSwitching] = useState<string>()
  const [policyBusy, setPolicyBusy] = useState<string>()

  if (!hasSession) {
    return (
      <div className="sf-root sf-mode-info">
        <Empty
          icon="info"
          title="还没有开始"
          detail="第一条消息会由系统选择方式。"
        />
        <div className="sf-mode-actions">
          <Action icon="extensions" label="查看全部方式" onClick={() => surfaces.open('extensions')}>
            查看全部方式
          </Action>
          <Action label="关闭当前方式" onClick={close}>关闭</Action>
        </div>
      </div>
    )
  }

  if (modeId === undefined || modeId === '') {
    return (
      <div className="sf-root sf-mode-info">
        <Empty
          icon="info"
          title="这个会话没有记录方式"
          detail="服务端没有为它记录模式，所以无法判断当前方式。"
        />
        <div className="sf-mode-actions">
          <Action label="关闭当前方式" onClick={close}>关闭</Action>
        </div>
      </div>
    )
  }

  const detail = detailState.detail
  const behavior = detail === undefined ? undefined : BEHAVIORS[detail.id] ?? detail.description ?? '按该模式的组织方式运行'
  const sourceText = detail === undefined
    ? undefined
    : detail.builtin
      ? '内置'
      : '文件模式'
  const filePath = detail === undefined || detail.builtin ? undefined : modeFilePath(status.data?.home, detail.id)
  const phases = detail === undefined ? [] : phasesOf(detail.organization)

  const capabilityRows: readonly KeyValueRow[] = detail === undefined
    ? []
    : [
        { label: '工具', value: toolsText(detail) },
        { label: '计划', value: planText(detail) },
        { label: '附件', value: attachmentsText(detail) },
      ]

  const sourceRows: readonly KeyValueRow[] = [
    { label: '方式 id', value: <code className="sf-mono">{modeId}</code> },
    ...(sourceText === undefined ? [] : [{ label: '来源', value: sourceText }]),
    ...(filePath === undefined ? [] : [{ label: '文件', value: <code className="sf-mono">{filePath}</code> }]),
  ]

  const copyId = (): void => {
    void navigator.clipboard.writeText(modeId).then(
      () => pushToast('已复制方式 id', 'success'),
      (error: unknown) => pushToast(`复制失败：${errorText(error)}`, 'error'),
    )
  }

  /**
   * 在当前会话上换一种方式；这是显式入口，不依赖路由器猜。
   */
  const changeMode = async (id: string): Promise<void> => {
    setSwitching(id)
    try {
      await switchToMode(id, { pin: true })
      header.reload()
      pushToast(`已换成${modeDisplayName(id)}，并固定为这个方式`, 'success')
    } catch (error) {
      pushToast(`没换成：${errorText(error)}`, 'error')
    } finally {
      setSwitching(undefined)
    }
  }

  /**
   * 固定当前方式：不换方式，只写 pinnedMode；之后消息不再判定。
   * 这是元数据写，不重建 harness。
   */
  const pinCurrent = async (): Promise<void> => {
    setPolicyBusy('pin')
    try {
      await setSessionPin(modeId, activeSessionId)
      header.reload()
      pushToast(`已固定为${modeDisplayName(modeId)}；消息不再判定`, 'success')
    } catch (error) {
      pushToast(`没有固定：${errorText(error)}`, 'error')
    } finally {
      setPolicyBusy(undefined)
    }
  }

  /**
   * 清掉固定方式，回到按策略判定。
   */
  const followSystem = async (): Promise<void> => {
    setPolicyBusy('follow')
    try {
      await followAutomaticMode()
      header.reload()
      pushToast('已取消固定；下一条消息重新参与判定', 'success')
    } catch (error) {
      pushToast(`没有取消固定：${errorText(error)}`, 'error')
    } finally {
      setPolicyBusy(undefined)
    }
  }

  const alternatives = (modes.data ?? []).filter((entry) => entry.id !== modeId)
  // 策略与固定方式只认会话头：读不到就说读不到，不拿本地默认值顶替。
  const headerMatches = header.data !== undefined && header.data.sessionId === activeSessionId
  const sessionPolicy = headerMatches ? header.data?.switchPolicy : undefined
  const defaultPolicy = header.data?.defaultSwitchPolicy
  const effectivePolicy = sessionPolicy ?? defaultPolicy
  const pinnedMode = headerMatches ? header.data?.pinnedMode : undefined
  const policySource = sessionPolicy !== undefined
    ? '会话设置'
    : defaultPolicy === undefined
      ? '宿主没有报告默认值'
      : '宿主默认'

  return (
    <div className="sf-root sf-mode-info">
      <header className="sf-mode-head">
        <p className="sf-mode-name">{modeDisplayName(modeId)}</p>
      </header>

      {detailState.error === undefined ? null : (
        <Failure message={detailState.error} onRetry={detailState.reload} />
      )}
      {detailState.loading && detail === undefined ? <Loading rows={3} label="正在读取当前方式" /> : null}

      {behavior === undefined ? null : <p className="sf-mode-behavior">{behavior}</p>}

      <Section title="换一种方式">
        {modes.loading && modes.data === undefined ? <p className="sf-note">正在读取可用方式…</p> : null}
        {modes.error === undefined ? null : <Failure message={modes.error} onRetry={modes.reload} />}
        {modes.data === undefined || modes.error !== undefined ? null : alternatives.length === 0 ? (
          <p className="sf-note">宿主只注册了当前这一种方式。</p>
        ) : (
          <div className="sf-mode-actions">
            {alternatives.map((entry) => (
              <Action
                key={entry.id}
                label={`换成${modeDisplayName(entry.id)}`}
                busy={switching === entry.id}
                disabled={switching !== undefined}
                onClick={() => void changeMode(entry.id)}
              >
                {modeDisplayName(entry.id)}
              </Action>
            ))}
          </div>
        )}
      </Section>

      <Section title="判定策略">
        {header.loading && header.data === undefined ? <p className="sf-note">正在读取会话策略…</p> : null}
        {header.error === undefined ? null : <Failure message={header.error} onRetry={header.reload} />}
        {header.data === undefined || header.error !== undefined ? null : (
          <>
            <p className="sf-note">
              {effectivePolicy === undefined
                ? '读不到当前策略：宿主没有报告会话策略，也没有报告默认值。'
                : effectivePolicy === 'hybrid'
                  ? `当前：Hybrid（${policySource}）——空闲提交时判一次方式。`
                  : `当前：Dynamic（${policySource}）——等同 Hybrid（未实现）。`}
            </p>
            {effectivePolicy !== 'dynamic' ? null : (
              <p className="sf-note" data-tone="warning">
                Dynamic 没有独立行为：与 Hybrid 相同，排队消息同样不参与判定。
              </p>
            )}
            <p className="sf-note">界面不提供策略开关；策略与固定方式都来自宿主会话头。</p>
          </>
        )}
      </Section>

      <Section title="固定方式">
        {header.data === undefined || header.error !== undefined ? (
          <p className="sf-note">读不到固定方式：会话头没有读到。</p>
        ) : pinnedMode === undefined ? (
          <>
            <p className="sf-note">没有固定；空闲提交时由路由器判断方式。</p>
            <div className="sf-mode-actions">
              <Action busy={policyBusy === 'pin'} disabled={policyBusy !== undefined} onClick={() => void pinCurrent()}>
                固定为{modeDisplayName(modeId)}
              </Action>
            </div>
          </>
        ) : (
          <>
            <p className="sf-note">已固定为{modeDisplayName(pinnedMode)}；消息不再判定方式。</p>
            <div className="sf-mode-actions">
              <Action busy={policyBusy === 'follow'} disabled={policyBusy !== undefined} onClick={() => void followSystem()}>
                跟随系统选择
              </Action>
            </div>
          </>
        )}
      </Section>

      {detail === undefined ? null : (
        <>
          <Section title="能力">
            <KeyValues rows={capabilityRows} />
          </Section>

          <Section title="组织方式">
            <p className="sf-note">{organizationText(detail)}</p>
            {phases.length === 0 ? null : (
              <ol className="sf-mode-phases" aria-label="阶段">
                {phases.map((phase, index) => (
                  <li className="sf-mode-phase" key={phase.id}>
                    <span className="sf-mode-phase-index">{String(index + 1).padStart(2, '0')}</span>
                    <code className="sf-mono">{phase.id}</code>
                    <span className="sf-mode-phase-kind">{phaseKindText(phase.tools)}</span>
                  </li>
                ))}
              </ol>
            )}
          </Section>

          <Section title="来源">
            <KeyValues rows={sourceRows} />
            {detail.builtin || filePath !== undefined ? null : (
              status.loading
                ? <p className="sf-note">正在读取宿主 home…</p>
                : status.error === undefined
                  ? <p className="sf-note">宿主没有报告 home，路径不可得。</p>
                  : <Failure message={status.error} onRetry={status.reload} />
            )}
          </Section>
        </>
      )}

      <div className="sf-mode-actions">
        <Action icon="copy" label="复制方式 id" onClick={copyId}>
          复制 id
        </Action>
        <Action icon="extensions" label="查看全部方式" onClick={() => surfaces.open('extensions')}>
          查看全部方式
        </Action>
        <Action label="关闭当前方式" onClick={close}>关闭</Action>
      </div>

      <p className="sf-footnote">
        这张卡只在查验时出现；想再核对，问一句“现在是什么模式？”。
      </p>
    </div>
  )
}
