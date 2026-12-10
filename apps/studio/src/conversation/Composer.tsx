import { useCallback, useEffect, useRef, useState } from 'react'
import type { ClipboardEvent, DragEvent, KeyboardEvent } from 'react'
import { formatAttachmentBytes } from '@new-harness/client-ui-core/attachments'
import {
  ensureHarnessSession,
  queueHarnessMessage,
  readHarnessSessionHeader,
  steerHarnessMessage,
  uploadFileAttachment,
  uploadImageAttachment,
} from '@new-harness/client-ui-core/harness-runtime'
import { modKey } from '@new-harness/client-ui-core/platform'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { useStudioMode, hasToolLoop, useModeContract } from '../runtime/mode'
import { useSurfaces } from '../runtime/surfaces'
import { switchToMode, routeMessage, routerContextOf, type ModeRoute } from '../runtime/router'
import { decideUiIntent } from '../runtime/ui-intent'
import { modeDisplayName } from './mode-name'
import { useCapabilityHost } from '../runtime/capability-host'
import type { CapabilityHostFacts } from '../runtime/capability-host'
import { activationIn } from '../runtime/capability-host'
import { capabilityErrorText } from '../runtime/capability'
import type { CapabilityIntent } from '../runtime/capability'
import { Icon } from '../ui/icons'
import { CapabilityNotice } from './CapabilityNotice'
import type { CapabilityNoticeModel } from './CapabilityNotice'
import { ImageThumb } from './AttachmentView'
import { ClearConfirmRow } from './ClearConfirmRow'
import { ServiceNotice } from './ServiceNotice'
import { useQueue } from './useQueue'

/** 一张正在上传的附件（还没有拿到服务端引用）。 */
interface Uploading {
  readonly id: string
  readonly name: string
  readonly kind: 'image' | 'file'
}

/** 输入区属性。 */
export interface ComposerProps {
  /** 摆放位置：空态居中用 `hero`，会话底部用 `docked`。 */
  readonly variant?: 'hero' | 'docked'
  /** 发出消息后的回调（会话用它把时间线贴回底部）。 */
  readonly onSend?: () => void
}

/** 输入框的唯一提示：不按模式改写，也不承诺“比这更具体的”意思。 */
const PLACEHOLDER = '有什么想做的？'

/**
 * 新会话还没有宿主会话，不能拿宿主 active 会话做模式路由，否则旧会话的
 * busy 状态会挡住新会话。首条消息只按明确的改产品/自我迭代意图选 react，
 * 其余按 chat；从第二条消息起才走宿主路由。
 * @param text - 用户消息。
 * @returns 草稿模式。
 */
function draftModeFor(text: string): 'chat' | 'react' {
  return /自我修改|自我迭代|自我优化|改自己|改产品|改这个产品|改\s*harness\s*自己|改.*(标题|文案|界面)/i.test(text)
    ? 'react'
    : 'chat'
}

/**
 * 找提供这个动作的能力；catalog 是宿主事实，不按动作 id 猜归属。
 * @param host - 能力宿主事实。
 * @param actionId - 动作 id。
 * @returns 能力 id；宿主目录里没有时 undefined。
 */
function capabilityOfAction(host: CapabilityHostFacts, actionId: string): string | undefined {
  return host.state?.catalog
    .find((capability) => capability.actions.some((action) => action.id === actionId))
    ?.id
}

/**
 * 把文件读成标准 base64（不带 `data:` 前缀）；附件接口只收这个形状。
 * @param file - 浏览器选中的文件。
 * @returns base64 文本。
 */
function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'))
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      if (comma < 0) {
        reject(new Error('读取文件失败'))
        return
      }
      resolve(result.slice(comma + 1))
    }
    reader.readAsDataURL(file)
  })
}

/**
 * 取图片文件的 MIME；只认附件服务白名单里的四种光栅图。
 * @param file - 浏览器选中的文件。
 * @returns 后端认识的图片 MIME；不是图片时为空串。
 */
function imageMediaTypeOf(file: File): string {
  const supported = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
  if (supported.includes(file.type)) return file.type
  const extension = file.name.split('.').pop()?.toLowerCase()
  if (extension === 'png') return 'image/png'
  if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg'
  if (extension === 'webp') return 'image/webp'
  if (extension === 'gif') return 'image/gif'
  return ''
}

/**
 * 取非图片文件的 MIME；浏览器没给 `type` 时退回二进制流。
 * @param file - 浏览器选中的文件。
 * @returns 交给附件接口的 mediaType。
 */
function fileMediaTypeOf(file: File): string {
  const mediaType = file.type.trim().toLowerCase()
  if (/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mediaType)) return mediaType
  return 'application/octet-stream'
}

/**
 * 计划开关：只在当前模式有工具循环、且宿主挂了 `planning` 行时出现。
 *
 * 状态来自服务端回读；草稿态只记在 `draftPlan`，建会话时由 store 带上。
 * @returns 开关按钮；当前模式不支持计划时为 null。
 */
function PlanToggle() {
  const plan = useStudioMode().plan
  const hasSession = useUIStore((state) => state.sessions.some((entry) => entry.id === state.activeSessionId))
  const sessionPlanning = useUIStore(
    (state) => state.sessions.find((entry) => entry.id === state.activeSessionId)?.planning,
  )
  const draftPlan = useUIStore((state) => state.draftPlan)
  const setPlanning = useUIStore((state) => state.setPlanning)
  const pushToast = useUIStore((state) => state.pushToast)

  if (!plan) return null

  const active = hasSession ? sessionPlanning === true : draftPlan

  return (
    <button
      type="button"
      className="chip"
      data-active={active ? 'true' : undefined}
      aria-pressed={active}
      title="计划：先给出计划，经你批准后再执行"
      onClick={() => {
        void setPlanning(!active).catch((failure: unknown) => {
          pushToast(`计划没有切换：${failure instanceof Error ? failure.message : String(failure)}`, 'error')
        })
      }}
    >
      <Icon name="plan" size={13} />
      <span>计划</span>
    </button>
  )
}

/**
 * 对话输入区：输入即路由，运行中排队/注入，附件与停止都在这里。
 *
 * 发送时先让宿主路由模型判定模式（`POST /api/session/route`），空态把模式写进
 * 草稿再建会话，已有会话模式不同则在同一会话上切换（`POST /api/session/mode`）
 * 后发送；路由失败显示原文与重试，不发送、不回落。运行中 Enter 排队、⌘↵ 注入，
 * 这两条不再经过路由。
 * @param props - 摆放位置与发送后回调。
 * @returns 输入区。
 */
export function Composer({ variant = 'docked', onSend }: ComposerProps) {
  const docked = variant === 'docked'
  const surfaces = useSurfaces()
  const capabilityHost = useCapabilityHost()

  const draft = useUIStore((state) => state.composerDraft)
  const attachments = useUIStore((state) => state.composerAttachments)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const hasSession = useUIStore((state) => state.sessions.some((entry) => entry.id === state.activeSessionId))
  const sessionMode = useUIStore(
    (state) => state.sessions.find((entry) => entry.id === state.activeSessionId)?.mode,
  )
  const modeState = useModeContract(hasSession ? sessionMode : undefined)
  const status = useUIStore(
    (state) => state.sessions.find((entry) => entry.id === state.activeSessionId)?.status,
  )
  const sessionPlanning = useUIStore(
    (state) => state.sessions.find((entry) => entry.id === state.activeSessionId)?.planning,
  )
  const draftPlan = useUIStore((state) => state.draftPlan)
  const awaitingApproval = useUIStore((state) => {
    const session = state.sessions.find((entry) => entry.id === state.activeSessionId)
    if (session === undefined || session.status !== 'waiting') return false
    return !session.messages.some(
      (item) => item.kind === 'question' && item.question.status === 'pending',
    )
  })
  const setComposerDraft = useUIStore((state) => state.setComposerDraft)
  const addAttachment = useUIStore((state) => state.addAttachment)
  const removeAttachment = useUIStore((state) => state.removeAttachment)
  const sendMessage = useUIStore((state) => state.sendMessage)
  const stopRun = useUIStore((state) => state.stopRun)
  const pushToast = useUIStore((state) => state.pushToast)

  const queue = useQueue(
    docked && hasSession ? activeSessionId : undefined,
    status === 'running' || status === 'waiting',
  )

  const [uploads, setUploads] = useState<readonly Uploading[]>([])
  const [dragging, setDragging] = useState(false)
  const [composing, setComposing] = useState(false)
  const [routing, setRouting] = useState(false)
  const [routeError, setRouteError] = useState<string | undefined>(undefined)
  const [modeNotice, setModeNotice] = useState<{ title: string; detail?: string }>()
  const [capabilityNotice, setCapabilityNotice] = useState<CapabilityNoticeModel>()
  const [clearPending, setClearPending] = useState(false)

  const composingRef = useRef(false)
  const routingRef = useRef(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const running = status === 'running'
  const waiting = status === 'waiting'
  // 附件只在“模式能用得上它们”时出现：工具循环模式能读文件，或者模式契约自己
  // 声明了 attachments 能力。single 模式（chat / debate）既没有工具也没有声明，
  // 给按钮只会让人以为传了有用。
  const modeUsesAttachments = modeState.contract !== undefined
    && (hasToolLoop(modeState.contract.organization)
      || modeState.contract.capabilities.attachments !== undefined)
  const attachmentsShown = docked && modeUsesAttachments
  const canAttach = attachmentsShown && !running && !waiting
  const canSend = draft.trim() !== '' || attachments.length > 0
  const planning = hasSession ? sessionPlanning === true : draftPlan

  const measure = useCallback(() => {
    const element = textareaRef.current
    if (element === null) return
    if (element.value === '') {
      element.style.height = ''
      return
    }
    const { scrollTop, selectionStart, value } = element
    const atEnd = document.activeElement === element && selectionStart === value.length
    element.style.height = '0px'
    element.style.height = `${Math.min(216, Math.max(52, element.scrollHeight))}px`
    // 光标在末尾时贴到底部，避免插入点跑到可见区域外。
    element.scrollTop = atEnd ? element.scrollHeight : scrollTop
  }, [])

  // 输入法组合期间不量高：强制重排会把组合串与候选框一起抖一下。
  useEffect(() => {
    if (composingRef.current) return
    measure()
  }, [draft, measure])

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true })
      measure()
    })
    return () => cancelAnimationFrame(frame)
  }, [measure])

  useEffect(() => {
    const onFocus = () => {
      const element = textareaRef.current
      if (element === null) return
      element.focus({ preventScroll: true })
      const at = element.value.length
      element.setSelectionRange(at, at)
    }
    window.addEventListener('studio:focus-composer', onFocus)
    return () => window.removeEventListener('studio:focus-composer', onFocus)
  }, [])

  const handleFiles = useCallback(async (files: readonly File[]) => {
    for (const file of files) {
      const imageType = imageMediaTypeOf(file)
      const entry: Uploading = {
        id: `up-${Math.random().toString(36).slice(2, 9)}`,
        name: file.name,
        kind: imageType === '' ? 'file' : 'image',
      }
      setUploads((current) => [...current, entry])
      try {
        const data = await readBase64(file)
        if (imageType !== '') {
          const ref = await uploadImageAttachment({ mediaType: imageType, data, name: file.name })
          addAttachment({
            id: ref.id,
            name: file.name,
            kind: 'image',
            size: formatAttachmentBytes(ref.size),
            ref,
          })
        } else {
          const ref = await uploadFileAttachment({
            mediaType: fileMediaTypeOf(file),
            data,
            name: file.name,
          })
          addAttachment({
            id: ref.id,
            name: file.name,
            kind: 'file',
            size: formatAttachmentBytes(ref.size),
            fileRef: ref,
          })
        }
      } catch (failure) {
        pushToast(
          `上传 ${file.name} 失败：${failure instanceof Error ? failure.message : String(failure)}`,
          'error',
        )
      } finally {
        setUploads((current) => current.filter((item) => item.id !== entry.id))
      }
    }
  }, [addAttachment, pushToast])

  const queueCurrent = useCallback(() => {
    const text = draft.trim()
    if (text === '') {
      pushToast('排队需要一段文字', 'info')
      return
    }
    const hadAttachments = attachments.length > 0
    void queueHarnessMessage(activeSessionId, text).then(
      () => {
        setComposerDraft('')
        if (hadAttachments) pushToast('排队只发送文本，附件留在输入框', 'info')
        void queue.refresh()
      },
      (failure: unknown) => {
        pushToast(`排队失败：${failure instanceof Error ? failure.message : String(failure)}`, 'error')
      },
    )
  }, [draft, attachments.length, activeSessionId, setComposerDraft, pushToast, queue])

  const steerCurrent = useCallback(() => {
    const text = draft.trim()
    if (text === '') return
    void steerHarnessMessage(activeSessionId, text).then(
      () => {
        setComposerDraft('')
        pushToast('已注入当前轮，下一步请求会看到它', 'success')
      },
      (failure: unknown) => {
        pushToast(
          `注入失败：${failure instanceof Error ? failure.message : String(failure)}；可以改用 Enter 排队`,
          'error',
        )
      },
    )
  }, [draft, activeSessionId, setComposerDraft, pushToast])

  /**
   * 在对话里执行一个能力动作。
   *
   * 没有激活时先请宿主发一条试用租约，再把动作放进那条激活里跑；已有激活就用它。
   * 结果挂到输入区的提示上，同时打开能力表面；动作失败保留输入，方便重试。
   *
   * @param intent - 宿主判定的动作与参数。
   */
  const runCapabilityAction = useCallback(async (
    intent: Extract<CapabilityIntent, { kind: 'act' }>,
  ): Promise<void> => {
    const capabilityId = capabilityOfAction(capabilityHost, intent.action)
    if (capabilityId === undefined) {
      setCapabilityNotice({
        tone: 'error',
        title: '宿主目录里没有这个动作，这条消息没有发出去。',
        detail: intent.action,
      })
      return
    }
    try {
      // 先读一次最新快照：本地轮询可能比“另一个壳刚结束试用”慢一拍。
      const fresh = await capabilityHost.readNow()
      let record = activationIn(fresh.state, capabilityHost.holderId, fresh.session, capabilityId)
      if (record === undefined) record = await capabilityHost.preview(capabilityId)
      const receipt = await capabilityHost.invoke(record.id, intent.action, intent.args)
      if (receipt.status === 'confirmation_required') {
        // 破坏性动作只拿到凭据：确认行在表面里，确认才执行；取消不发执行请求。
        const title = capabilityHost.state?.catalog.find((entry) => entry.id === capabilityId)?.title ?? '能力'
        setCapabilityNotice({
          tone: 'question',
          title: receipt.confirmation?.message ?? '这个动作需要确认。',
          detail: `在打开的「${title}」里确认后才执行；取消不会执行。`,
          surfaceId: `capability:${capabilityId}`,
          openLabel: '打开',
        })
        useUIStore.getState().setComposerDraft('')
        surfaces.open(`capability:${capabilityId}`)
        return
      }
      if (receipt.status !== 'done') {
        setCapabilityNotice({
          tone: 'error',
          title: `没有做成：${receipt.error?.message ?? `回执状态是 ${receipt.status}。`}`,
        })
        return
      }
      const trial = record.status === 'preview'
      setCapabilityNotice({
        tone: trial ? 'trial' : 'done',
        title: receipt.receipt ?? '做完了',
        ...(trial ? { detail: '这次操作只进了试用，没有保存。' } : {}),
        surfaceId: `capability:${capabilityId}`,
        openLabel: '打开',
      })
      useUIStore.getState().setComposerDraft('')
      surfaces.open(`capability:${capabilityId}`)
    } catch (failure) {
      setCapabilityNotice({
        tone: 'error',
        title: '没有做成。',
        detail: capabilityErrorText(failure),
      })
    }
  }, [capabilityHost, surfaces])

  /**
   * 能力路由与模式路由一起判断，谁先给出结果都不会白等。
   *
   * 能力路由是第一次模型调用，立刻发出；读 pin / 候选集的快速 HTTP 同时在跑。
   * 只要真的会路由（没有 pin、候选集非空），模式路由紧接着与能力路由并行发起，
   * 发送前只等较慢的那条。能力路由给出 act/clarify 时模式路由的结果作废，挂一个
   * 空 catch 避免未处理的拒绝。
   *
   * 失败语义不变：能力路由失败保留输入并显示原文，不把失败当成普通对话悄悄发
   * 出去；模式路由失败同样不发送、保留输入。
   */
  const startRoute = useCallback(async () => {
    const text = draft.trim()
    if (text === '' || routingRef.current) return
    routingRef.current = true
    setRouting(true)
    setRouteError(undefined)
    setCapabilityNotice(undefined)
    const before = useUIStore.getState()
    const session = before.sessions.find((entry) => entry.id === before.activeSessionId)
    const sessionId = session?.id
    const context = routerContextOf(session?.messages ?? [])
    const surfaceChoices = surfaces.defs
      .filter((def) => def.hidden !== true)
      .map((def) => ({ id: def.id, title: def.title }))

    // 第一次模型调用：能力判定。不等任何 HTTP 就发出去。
    const capabilityPromise = capabilityHost.resolve(text, context)
    // 能力路由可能先返回 act/clarify，或读取会话头时提前失败；那之后模式路由的结果
    // 不再使用（见下面的空 catch），这里先挂住避免未处理的拒绝。真正要用的失败
    // 仍然由下面的 await 抛出。
    void capabilityPromise.catch(() => {})

    /** 模式路由的候选集与当前方式；pin / 空候选集 / 新会话时不会发模式路由。 */
    let routePromise: Promise<ModeRoute> | undefined
    const prepare = (async (): Promise<{ candidateIds: readonly string[]; hostMode?: string }> => {
      if (sessionId === undefined) {
        // 新会话还没有宿主会话；拿宿主 active 旧会话读模式或路由会被旧轮 busy 挡住。
        return { candidateIds: [] }
      }
      const modesState = useUIStore.getState()
      if (modesState.modesError !== undefined) {
        // 模式列表读失败过：这次发送先重读一次，仍失败就按“判断失败”处理，不悄悄发。
        await modesState.refreshModes()
      }
      const refreshed = useUIStore.getState()
      if (refreshed.modesError !== undefined) {
        throw new Error(`读不到可用方式，这条消息没有发出去：${refreshed.modesError}`)
      }
      const routable = refreshed.modes.filter((mode) => mode.routable)
      // 固定方式与当前方式都读宿主会话事实（GET /api/session），不读本地会话缓存：
      // 另一个客户端刚设的 pin、刷新前留下的 pin 都必须在这里生效。
      let hostMode: string | undefined
      let pinnedMode: string | undefined
      if (sessionId !== undefined) {
        await ensureHarnessSession(sessionId)
        const header = await readHarnessSessionHeader(sessionId)
        if (header.sessionId !== undefined && header.sessionId !== sessionId) {
          throw new Error(
            `宿主把这条消息解析成了另一个会话（${header.sessionId}），它没有发出去。`,
          )
        }
        if (header.mode === undefined) {
          throw new Error('宿主没有报告这个会话当前的方式，这条消息没有发出去。')
        }
        hostMode = header.mode
        pinnedMode = header.pinnedMode
      }
      const candidateIds = routable.map((mode) => mode.id)
      // pin 存在时路由次数为 0，候选集为空是“没有选择”，也不调路由器。
      if (pinnedMode === undefined && candidateIds.length > 0) {
        routePromise = routeMessage(text, context, surfaceChoices, sessionId)
        void routePromise.catch(() => {})
      }
      return { candidateIds, ...(hostMode === undefined ? {} : { hostMode }) }
    })()
    // 能力路由先给出 act/clarify 时不再等 prepare，它的失败也就不再有人看。
    void prepare.catch(() => {})

    /**
     * 按路由判定把这句话发出去；普通路由与界面动作共用这一段判定，不各写一份。
     *
     * 路由期间切了会话时不发、输入保留；要先换会话时建新会话、把判定出的方式写成
     * 新会话的草稿方式再发；同一会话里方式相同直接发，不同先切成功再发并显示
     * `方式换成…`（自动切不写 pin）。
     * @param route - 路由判定：方式与理由。
     * @param hostMode - 宿主报告的当前方式；没有会话时 undefined。
     * @param options - `newSession` 为 true 表示先把这句话发进一个新会话。
     */
    const sendUnderRoute = async (
      route: ModeRoute,
      hostMode: string | undefined,
      options: { readonly newSession?: boolean } = {},
    ): Promise<void> => {
      const deliver = () => {
        useUIStore.getState().sendMessage(text)
        onSend?.()
      }
      const current = useUIStore.getState()
      const stillHere = current.sessions.find((entry) => entry.id === current.activeSessionId)?.id
      // 路由期间切了会话：不把这条消息发到另一条会话里，输入保留。
      if (stillHere !== sessionId) return
      if (options.newSession === true) {
        // 新会话用判定出的方式：hero 页的默认草稿不吃，否则这句话跑在别的方式里。
        current.createSession()
        window.dispatchEvent(new CustomEvent('studio:focus-composer'))
        useUIStore.getState().setDraftMode(route.mode)
        deliver()
        return
      }
      if (hostMode === route.mode) {
        // 宿主报告的方式与判定相同：直接发送，不调用 /api/session/mode。
        deliver()
        return
      }
      // 先切成功再发送；切失败保留输入、显示原文，会话保持可用。
      // 这是路由器的自动切，不写 pin：pin 只能来自用户的显式动作。
      await switchToMode(route.mode)
      setModeNotice({
        title: `方式换成${modeDisplayName(route.mode)}`,
        ...(route.reason === undefined ? {} : { detail: route.reason }),
      })
      deliver()
    }

    try {
      let intent: CapabilityIntent
      try {
        intent = await capabilityPromise
      } catch (failure) {
        setCapabilityNotice({
          tone: 'error',
          title: '能力路由没有完成，这条消息没有发出去。',
          detail: capabilityErrorText(failure),
        })
        return
      }
      if (intent.kind === 'clarify') {
        setCapabilityNotice({ tone: 'question', title: intent.question })
        return
      }
      if (intent.kind === 'act') {
        await runCapabilityAction(intent)
        return
      }
      if (sessionId === undefined) {
        // 新会话的第一条消息不拿旧 active 会话做路由；先按明确意图落草稿模式，
        // sendMessage 再建新宿主会话。第二条起才走真实路由。
        const current = useUIStore.getState()
        current.setDraftMode(draftModeFor(text))
        current.sendMessage(text)
        onSend?.()
        return
      }
      // pass / unsupported 都不是能力动作，继续按模式策略决定：pin / 候选集 / 路由。
      const { candidateIds, hostMode } = await prepare
      if (routePromise === undefined) {
        // 固定了方式或候选集为空：不路由，按会话当前方式直接发送。
        const current = useUIStore.getState()
        current.sendMessage(text)
        onSend?.()
        return
      }
      const route = await routePromise
      if (!candidateIds.includes(route.mode)) {
        // 路由器给了候选集之外的方式：按路由失败处理，不切、不发。
        throw new Error(`模式路由给出了候选集之外的方式：${route.mode}`)
      }
      if (route.ui !== undefined) {
        // 界面是动作的投影：投影照常发生，这句话也照常作为一条用户消息发出去。
        // 只有清空全部会话例外——破坏性、要确认，只出确认条。
        const decision = decideUiIntent(
          route.ui,
          surfaces.defs.map((def) => def.id),
          sessionId !== undefined,
        )
        if (decision.confirmClear) {
          setClearPending(true)
          return
        }
        if (decision.missingSurface !== undefined) {
          // 打开失败要用户看得见：缺的表面直接说出来，这句话照常发。
          pushToast(`没有「${decision.missingSurface}」这个表面，这条消息照常发送`, 'error')
        }
        if (decision.open !== undefined) surfaces.open(decision.open)
        if (decision.send) await sendUnderRoute(route, hostMode, { newSession: decision.newSession })
        return
      }
      await sendUnderRoute(route, hostMode)
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure)
      if (/agent is busy|busy; wait|执行中/i.test(message)) {
        // 上一轮还在跑：这不是“没听懂”，也不该让用户重说；直接排队。
        setRouteError(undefined)
        pushToast('上一轮还在跑，这条消息已排队', 'info')
        queueCurrent()
        return
      }
      setRouteError(message)
    } finally {
      routingRef.current = false
      setRouting(false)
    }
  }, [draft, onSend, surfaces, capabilityHost, runCapabilityAction, pushToast, queueCurrent])

  const submit = useCallback(() => {
    if (routingRef.current || awaitingApproval) return
    if (running) {
      queueCurrent()
      return
    }
    if (waiting) {
      sendMessage()
      return
    }
    if (draft.trim() === '') {
      // 只有附件：没有可路由的文字，按原样发送。
      if (attachments.length > 0) {
        sendMessage()
        onSend?.()
      }
      return
    }
    void startRoute()
  }, [routingRef, awaitingApproval, running, waiting, draft, attachments.length, queueCurrent, sendMessage, onSend, startRoute])

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter') return
    // 输入法正在组合时 Enter 属于候选词确认，不是发送。
    if (event.nativeEvent.isComposing) return
    const mod = event.metaKey || event.ctrlKey
    if (!mod && event.shiftKey) return
    event.preventDefault()
    if (routingRef.current) return
    if (running) {
      if (mod) steerCurrent()
      else queueCurrent()
      return
    }
    submit()
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!canAttach) return
    const files: File[] = []
    for (let index = 0; index < event.clipboardData.items.length; index += 1) {
      const item = event.clipboardData.items[index]
      if (item.kind !== 'file') continue
      const file = item.getAsFile()
      if (file !== null) files.push(file)
    }
    if (files.length === 0) return
    event.preventDefault()
    void handleFiles(files)
  }

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!canAttach) return
    event.preventDefault()
    setDragging(true)
  }

  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    setDragging(false)
  }

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!canAttach) return
    event.preventDefault()
    setDragging(false)
    const files = Array.from(event.dataTransfer.files)
    if (files.length > 0) void handleFiles(files)
  }

  const sendHint = awaitingApproval
    ? '先在对话里处理待批准的请求，或停止本轮…'
    : running
      ? `运行中：Enter 排队，${modKey('↵')} 注入当前轮`
      : PLACEHOLDER
  const showPlaceholder = draft.length === 0 && !composing

  return (
    <div className="composer-shell" data-variant={variant}>
      {docked ? <ServiceNotice variant="strip" /> : null}

      {clearPending ? (
        <ClearConfirmRow
          onKeep={() => {
            setClearPending(false)
            textareaRef.current?.focus({ preventScroll: true })
          }}
        />
      ) : null}

      {modeNotice === undefined ? null : (
        <div className="capability-notice" data-tone="trial" role="status">
          <Icon name="bolt" size={14} />
          <div className="capability-notice-body">
            <span className="capability-notice-title">{modeNotice.title}</span>
            {modeNotice.detail === undefined ? null : (
              <span className="capability-notice-detail">{modeNotice.detail}</span>
            )}
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={() => setModeNotice(undefined)}
            aria-label="收起"
          >
            <Icon name="close" size={13} />
          </button>
        </div>
      )}

      {capabilityNotice === undefined ? null : (
        <CapabilityNotice
          notice={capabilityNotice}
          onOpen={() => {
            if (capabilityNotice.surfaceId !== undefined) surfaces.open(capabilityNotice.surfaceId)
          }}
          onDismiss={() => setCapabilityNotice(undefined)}
        />
      )}

      {routeError === undefined ? null : (
        <div className="dock-error" role="alert">
          <Icon name="alert" size={13} />
          <span className="dock-error-text">
            这条消息没有发出去。
            <span className="dock-error-detail">{routeError}</span>
          </span>
          <button
            type="button"
            className="menu-link"
            onClick={() => {
              setRouteError(undefined)
              void startRoute()
            }}
          >
            再试一次
          </button>
        </div>
      )}

      {docked && (queue.entries.length > 0 || queue.error !== undefined) ? (
        <div className="queue" aria-label="排队中的消息">
          {queue.entries.length > 0 ? (
            <>
              <div className="queue-head">
                <Icon name="clock" size={12} />
                <span>{queue.entries.length} 条消息排队中</span>
                <span className="queue-hint">当前轮结束后按顺序执行；不重新判定方式</span>
              </div>
              <ol className="queue-list">
                {queue.entries.map((entry) => (
                  <li className="queue-item" key={entry.id}>
                    <span className="queue-text">{entry.content}</span>
                    <button
                      type="button"
                      className="chip-remove"
                      onClick={() => void queue.remove(entry.id)}
                      aria-label="移除这条排队消息"
                      title="移除"
                    >
                      <Icon name="close" size={11} />
                    </button>
                  </li>
                ))}
              </ol>
            </>
          ) : null}
          {queue.error === undefined ? null : (
            <div className="queue-error">
              <span>读取排队列表失败：{queue.error}</span>
              <button type="button" className="menu-link" onClick={() => void queue.refresh()}>
                重试
              </button>
            </div>
          )}
        </div>
      ) : null}

      <div
        className="composer"
        data-variant={variant}
        data-dragging={dragging ? 'true' : undefined}
        data-routing={routing ? 'true' : undefined}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        {docked && attachmentsShown ? (
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="composer-file-input"
            onChange={(event) => {
              const files = Array.from(event.target.files ?? [])
              event.target.value = ''
              void handleFiles(files)
            }}
          />
        ) : null}

        {docked && (attachments.length > 0 || uploads.length > 0) ? (
          <div className="composer-attachments">
            {attachments.map((attachment) => (
              <span className="composer-attachment" key={attachment.id}>
                {attachment.kind === 'image' && attachment.ref !== undefined ? (
                  <ImageThumb
                    attachment={attachment}
                    imageRef={attachment.ref}
                    className="composer-thumb"
                  />
                ) : (
                  <Icon name="file" size={13} />
                )}
                <span className="composer-attachment-name">{attachment.name}</span>
                {attachment.size === undefined ? null : (
                  <span className="composer-attachment-size mono">{attachment.size}</span>
                )}
                <button
                  type="button"
                  className="chip-remove"
                  onClick={() => removeAttachment(attachment.id)}
                  aria-label={`移除 ${attachment.name}`}
                  title="移除"
                >
                  <Icon name="close" size={11} />
                </button>
              </span>
            ))}
            {uploads.map((upload) => (
              <span className="composer-attachment is-uploading" key={upload.id}>
                <Icon name={upload.kind === 'image' ? 'image' : 'file'} size={13} />
                <span className="composer-attachment-name">{upload.name}</span>
                <span className="composer-attachment-size">上传中…</span>
              </span>
            ))}
          </div>
        ) : null}

        {docked && planning ? (
          <div className="composer-plan" role="status">
            <Icon name="plan" size={12} />
            <span>计划：先给出计划，经你批准后再执行</span>
          </div>
        ) : null}

        <div className="composer-field">
          <textarea
            ref={textareaRef}
            className="composer-input"
            value={draft}
            rows={1}
            aria-label="消息"
            aria-placeholder={sendHint}
            aria-busy={routing}
            spellCheck={false}
            readOnly={routing}
            disabled={awaitingApproval}
            onChange={(event) => setComposerDraft(event.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onCompositionStart={() => {
              composingRef.current = true
              setComposing(true)
            }}
            onCompositionEnd={() => {
              composingRef.current = false
              setComposing(false)
              measure()
            }}
          />
          {showPlaceholder ? (
            <div className="composer-placeholder" key={sendHint} aria-hidden="true">
              {sendHint}
            </div>
          ) : null}
        </div>

        <div className="composer-bar">
          {docked && attachmentsShown ? (
            <div className="composer-tools">
              <button
                type="button"
                className="icon-button quiet"
                aria-label="添加附件"
                title={canAttach ? '添加图片或文件（也可以粘贴、拖入）' : '运行中只能发送文本'}
                disabled={!canAttach}
                onClick={() => fileInputRef.current?.click()}
              >
                <Icon name="paperclip" size={16} />
              </button>
            </div>
          ) : (
            <span className="composer-bar-spacer" aria-hidden="true" />
          )}
          <div className="composer-actions">
            {docked ? <PlanToggle /> : null}
            {running || waiting ? (
              <button
                type="button"
                className="send-button is-stop"
                aria-label="停止运行"
                title="停止运行"
                onClick={() => stopRun()}
              >
                <Icon name="stop" size={14} />
              </button>
            ) : (
              <button
                type="button"
                className="send-button"
                aria-label="发送消息"
                title="发送（Enter）"
                disabled={!canSend || awaitingApproval || routing}
                onClick={submit}
              >
                <Icon name="send" size={15} />
              </button>
            )}
          </div>
        </div>

        {dragging ? (
          <div className="composer-drop" aria-hidden="true">
            <Icon name="paperclip" size={15} />
            <span>松开以添加附件</span>
          </div>
        ) : null}
      </div>
    </div>
  )
}
