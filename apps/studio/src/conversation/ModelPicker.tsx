import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import {
  currentSelectionOf,
  endpointStatusOf,
  filterEndpoints,
  modelEndpointsOf,
  pickerModelOf,
  type PickerEndpoint,
  type PickerModel,
} from '@new-harness/client-ui-core/model-picker'
import { useUIStore } from '@new-harness/client-ui-core/store'
import type { Effort } from '@new-harness/client-ui-core/types'
import { useSurfaces } from '../runtime/surfaces'
import { Icon } from '../ui/icons'

/**
 * 模型选择器：说清楚"这一轮由哪个端点上的哪个模型来跑"，并且当场就能换。
 *
 * 它替换的是设置页里那个"设为默认模型"——那是写 `llm.json` 的部署动作，改的是
 * 以后新建会话的默认，不是当前会话。这里换的是会话选择（`POST /api/session/model`），
 * 下一轮请求生效；草稿态（还没有会话）换的是首条消息要用的选择。
 *
 * 界面只回答三件事：现在用的是什么、还有哪些可选、为什么某个端点没有模型。
 * 端点按宿主挂载顺序分组，不按模型名里的厂商猜归属；读不到的端点连原因一起摆出来，
 * 不藏。
 */

/** 选择器摆放的位置：输入栏里的 chip，或空态页的那一行入口。 */
export type ModelPickerVariant = 'composer' | 'hero'

/** 浮层宽度、视口边距、与输入卡的间距，以及高度的上下限；打开时按输入卡位置算一次。 */
const PANEL_WIDTH = 360
const VIEWPORT_MARGIN = 12
const PANEL_GAP = 8
const PANEL_MIN_HEIGHT = 180
const PANEL_MAX_HEIGHT = 460

/** 浮层的位置，按触发器矩形算出来。 */
interface PanelBox {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly maxHeight: number
}

/**
 * 按锚点位置算浮层位置。
 *
 * 锚点永远是整张输入卡：输入栏里的 chip 贴在卡片底行，空态入口在卡片下方。
 * 浮层不压在卡上——会话态往上开，空态往下开；首选方向放不下时才换边。
 * @param rect - 输入卡矩形。
 * @param variant - 摆放位置。
 * @returns 固定定位用的坐标与尺寸。
 */
function panelBoxOf(rect: DOMRect, variant: ModelPickerVariant): PanelBox {
  const width = Math.min(PANEL_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2)
  const left = Math.min(
    Math.max(VIEWPORT_MARGIN, rect.left),
    window.innerWidth - width - VIEWPORT_MARGIN,
  )
  const above = rect.top - VIEWPORT_MARGIN - PANEL_GAP
  const below = window.innerHeight - rect.bottom - VIEWPORT_MARGIN - PANEL_GAP
  const preferUp = variant === 'composer'
  const roomPreferred = preferUp ? above : below
  const roomFallback = preferUp ? below : above
  const usePreferred = roomPreferred >= PANEL_MIN_HEIGHT || roomPreferred >= roomFallback
  const openUp = usePreferred ? preferUp : !preferUp
  const room = usePreferred ? roomPreferred : roomFallback
  const maxHeight = Math.min(PANEL_MAX_HEIGHT, Math.max(PANEL_MIN_HEIGHT, room))
  const top = openUp ? rect.top - PANEL_GAP - maxHeight : rect.bottom + PANEL_GAP
  return { left, top: Math.max(VIEWPORT_MARGIN, top), width, maxHeight }
}

/**
 * 端点状态的一句话；失败原因由调用方决定要不要展开。
 * @param endpoint - 端点。
 * @returns 给人看的状态词。
 */
function endpointStateText(endpoint: PickerEndpoint): string {
  const status = endpointStatusOf(endpoint)
  if (status === 'ready') return `${endpoint.models.length} 个模型`
  if (status === 'empty') return '还没有模型目录'
  return endpoint.configured ? '目录读取失败' : '未配置'
}

/**
 * 端点是否声明这个模型免费。
 *
 * 判据只看端点声明的价格：输入与输出都有声明且都是 0 才算免费。只声明了其中一项、
 * 或没有价格数据时一律不算——名字里带 free 不是价格，不能拿它当事实。
 * @param model - 模型。
 * @returns 两项价格都声明为 0 时为 true。
 */
function isFreeModel(model: PickerModel): boolean {
  return model.priceIn === 0 && model.priceOut === 0
}

/**
 * 上下文窗口的紧凑写法：百万级用 M，其余用 k。
 * @param tokens - 端点声明的上下文窗口。
 * @returns 形如 `1M` / `262k` 的短文本。
 */
function contextLabel(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  }
  return `${Math.round(tokens / 1000)}k`
}

/**
 * 模型的一行元信息。
 *
 * 只写上下文窗口，外加两组**例外**：不能看图、没有推理档位。列表里一行两段文字
 * 已经足够——把「可看图」「可调推理」这类默认能力也逐条写出来，34 行会变成 34 段
 * 说明，模型名与 id 被挤到看不见。端点没声明的事实不写，不猜。
 * @param model - 模型。
 * @returns 元信息片段；什么都没有时为空数组。
 */
function modelMeta(model: PickerModel): readonly string[] {
  const parts: string[] = []
  if (model.contextWindow !== undefined) parts.push(contextLabel(model.contextWindow))
  if (model.inputModalities !== undefined && !model.inputModalities.includes('image')) {
    parts.push('不支持图片')
  }
  if (model.reasoningEfforts.length === 0) parts.push('无推理档位')
  return parts
}

/** 推理档位的中文名；端点给了 label 就用 label。 */
const EFFORT_NAMES: Record<string, string> = { low: '低', medium: '中', high: '高' }

/**
 * 模型选择器。
 * @param props - 摆放位置。
 * @returns 触发器与浮层。
 */
export function ModelPicker({ variant }: { variant: ModelPickerVariant }) {
  const surfaces = useSurfaces()
  const catalog = useUIStore((state) => state.modelCatalog)
  const modelsLoaded = useUIStore((state) => state.modelsLoaded)
  const modelsError = useUIStore((state) => state.modelsError)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const session = useUIStore((state) => state.sessions.find((entry) => entry.id === state.activeSessionId))
  const draftProvider = useUIStore((state) => state.draftProvider)
  const draftModel = useUIStore((state) => state.draftModel)
  const draftEffort = useUIStore((state) => state.draftEffort)
  const setModel = useUIStore((state) => state.setModel)
  const setEffort = useUIStore((state) => state.setEffort)
  const refreshModels = useUIStore((state) => state.refreshModels)
  const pushToast = useUIStore((state) => state.pushToast)

  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const [box, setBox] = useState<PanelBox>()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  const endpoints = useMemo(() => modelEndpointsOf(catalog ?? { providers: [] }), [catalog])
  const fallbackCatalog = catalog ?? { default: { provider: '', model: '' }, primaryRoutes: [] }
  // 会话态读会话自己的选择，草稿态读草稿；都没有才退回宿主报告的选择。
  // 不能反过来：刚切完、目录还没重读时，宿主报告的 selection 还是旧的。
  const selection = session !== undefined && session.model !== '' && session.provider !== undefined
    ? {
      provider: session.provider,
      model: session.model,
      ...(session.effort === undefined ? {} : { reasoningEffort: session.effort }),
    }
    : draftProvider !== '' && draftModel !== ''
      ? {
        provider: draftProvider,
        model: draftModel,
        ...(draftEffort === undefined ? {} : { reasoningEffort: draftEffort }),
      }
      : currentSelectionOf(fallbackCatalog, undefined)
  const currentModel = selection === undefined
    ? undefined
    : pickerModelOf(endpoints, selection.provider, selection.model)
  const currentEndpoint = selection === undefined
    ? undefined
    : endpoints.find((endpoint) => endpoint.id === selection.provider)

  const visible = useMemo(() => filterEndpoints(endpoints, query), [endpoints, query])
  /** 键盘上下移动的顺序：把可见端点里的模型摊平。 */
  const flat = useMemo(
    () => visible.flatMap((endpoint) => endpoint.models.map((model) => ({ endpoint: endpoint.id, model }))),
    [visible],
  )
  /** 行 → 摊平下标。目录可能有几百个模型，逐行 findIndex 会让渲染变成平方级。 */
  const rowIndex = useMemo(() => {
    const index = new Map<string, number>()
    flat.forEach((entry, position) => index.set(`${entry.endpoint}\u0000${entry.model.id}`, position))
    return index
  }, [flat])
  /** 列表与行的 id：搜索框用 `aria-activedescendant` 指向当前光标行。 */
  const listId = useId()
  const optionIdOf = (position: number) => `${listId}-opt-${position}`

  const close = useCallback(() => {
    setOpen(false)
    setQuery('')
    setCursor(0)
  }, [])

  const position = useCallback(() => {
    const trigger = triggerRef.current
    if (trigger === null) return
    // 锚点是整张输入卡：chip 在卡片底行、空态入口在卡片下方，浮层始终停在卡片外。
    const card = trigger.closest('.composer')
    const anchor = card === null ? trigger.getBoundingClientRect() : card.getBoundingClientRect()
    setBox(panelBoxOf(anchor, variant))
  }, [variant])

  useEffect(() => {
    if (!open) return
    position()
    searchRef.current?.focus()
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target === null) return
      if (panelRef.current?.contains(target) === true || triggerRef.current?.contains(target) === true) return
      close()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    const onLayout = () => position()
    document.addEventListener('pointerdown', onPointer, true)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', onLayout)
    window.addEventListener('scroll', onLayout, true)
    return () => {
      document.removeEventListener('pointerdown', onPointer, true)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onLayout)
      window.removeEventListener('scroll', onLayout, true)
    }
  }, [open, close, position])

  // 打开时光标落在当前模型上：选中项可能排在几十个模型之后，不给光标就等于让
  // 键盘从第一行开始摸黑找；列表同时滚到它，省掉一次手动滚动。
  useEffect(() => {
    if (!open) return
    const index = flat.findIndex(
      (entry) => entry.endpoint === selection?.provider && entry.model.id === selection?.model,
    )
    setCursor(index < 0 ? 0 : index)
  }, [open, flat, selection?.provider, selection?.model])

  // 光标移动后把它滚进可视区，方向键与悬停都走这一条。
  useEffect(() => {
    if (!open) return
    const row = panelRef.current?.querySelector('[data-cursor="true"]')
    if (row instanceof HTMLElement) row.scrollIntoView({ block: 'nearest' })
  }, [open, cursor])

  const choose = useCallback(async (endpoint: string, model: string) => {
    // 点到自己身上不是"切换"：不重发请求，也不报一次没有发生的事。
    if (selection?.provider === endpoint && selection.model === model) {
      close()
      return
    }
    const label = pickerModelOf(endpoints, endpoint, model)?.label ?? model
    close()
    try {
      await setModel(endpoint, model)
    } catch {
      // 失败已由 store 回滚并报出真实原因；这里不再叠一条"已切换"。
      return
    }
    // 会话态才提示生效时机；草稿态的选择要等首条消息建会话，说什么“下一轮”都是假话。
    if (session !== undefined) pushToast(`已切换到 ${label}，下一次请求生效`, 'success')
  }, [endpoints, setModel, close, session, pushToast, selection?.provider, selection?.model])

  const pickEffort = (effort: Effort | undefined) => {
    setEffort(effort)
  }

  const onPanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (flat.length === 0) return
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : -1
      setCursor((index) => (index + delta + flat.length) % flat.length)
      return
    }
    if (event.key === 'Enter') {
      const entry = flat[cursor]
      if (entry === undefined) return
      event.preventDefault()
      void choose(entry.endpoint, entry.model.id)
    }
  }

  const label = currentModel?.label ?? selection?.model ?? (modelsLoaded ? '没有可用模型' : '模型未读到')
  const dot = currentModel === undefined
    ? 'error'
    : currentEndpoint === undefined || endpointStatusOf(currentEndpoint) === 'failed'
      ? 'warning'
      : 'ok'
  // 有端点读不到目录、或整份目录没读到时，才给出重读入口。
  const broken = modelsError !== undefined || endpoints.some((endpoint) => endpointStatusOf(endpoint) === 'failed')

  const trigger = variant === 'hero' ? (
    <button
      ref={triggerRef}
      type="button"
      className="hero-entry"
      aria-haspopup="dialog"
      aria-expanded={open}
      title="选择这一轮使用的端点与模型"
      onClick={() => (open ? close() : setOpen(true))}
    >
      <span className="hero-entry-dot" data-tone={dot} aria-hidden="true" />
      <span className="hero-entry-text model-picker-label">{label}</span>
      <Icon name="chevron-down" size={13} />
    </button>
  ) : (
    <button
      ref={triggerRef}
      type="button"
      className="model-chip"
      data-state={dot}
      aria-haspopup="dialog"
      aria-expanded={open}
      title={selection === undefined ? '选择模型' : `${selection.provider} / ${selection.model}`}
      onClick={() => (open ? close() : setOpen(true))}
    >
      <span className="model-chip-dot" data-state={dot} aria-hidden="true" />
      <span className="model-chip-label">{label}</span>
      <Icon name="chevron-down" size={12} />
    </button>
  )

  return (
    <>
      {trigger}
      {open && box !== undefined ? createPortal(
        <div
          ref={panelRef}
          className="model-picker"
          role="dialog"
          aria-label="选择模型"
          style={{ left: box.left, top: box.top, width: box.width, maxHeight: box.maxHeight }}
          onKeyDown={onPanelKeyDown}
        >
          <div className="model-picker-search">
            <Icon name="search" size={14} />
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setCursor(0)
              }}
              placeholder="搜索端点或模型"
              spellCheck={false}
              role="combobox"
              aria-label="搜索模型"
              aria-expanded="true"
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={flat.length === 0 ? undefined : optionIdOf(cursor)}
            />
            {query === '' ? null : (
              <button type="button" className="icon-button quiet" aria-label="清空搜索" onClick={() => setQuery('')}>
                <Icon name="close" size={12} />
              </button>
            )}
          </div>

          {/* 列表是 listbox、行是 option：焦点留在搜索框，靠 activedescendant 指行，
              键盘不必 Tab 过几十个按钮，屏幕阅读器也能读出当前行。 */}
          <div className="model-picker-list" id={listId} role="listbox" aria-label="可选模型">
            {selection !== undefined && currentModel === undefined ? (
              // 会话记着的模型不在目录里（端点换了、模型下架了）：说清楚这一点，
              // 否则面板里一个勾都没有，看起来像选择丢了。
              <p className="model-picker-note" data-tone="warning">
                <Icon name="alert" size={12} />
                <span>
                  {`现在用的是 ${selection.model}，${currentEndpoint?.label ?? selection.provider} 没有报告它。选一个下面的模型替换。`}
                </span>
              </p>
            ) : null}
            {endpoints.length === 0 ? (
              <p className="model-picker-note">
                {modelsLoaded
                  ? '宿主没有报告任何端点。'
                  : `端点目录还没有读到${modelsError === undefined ? '' : `：${modelsError}`}`}
              </p>
            ) : visible.length === 0 ? (
              <p className="model-picker-note">没有匹配「{query.trim()}」的模型。</p>
            ) : (
              visible.map((endpoint) => {
                const status = endpointStatusOf(endpoint)
                return (
                  <section className="model-picker-group" key={endpoint.id} role="group" aria-label={endpoint.label}>
                    <header className="model-picker-group-head">
                      <span className="model-picker-group-name">{endpoint.label}</span>
                      <span className="model-picker-group-meta" data-state={status}>
                        {endpointStateText(endpoint)}
                      </span>
                    </header>
                    {status === 'failed' ? (
                      <p className="model-picker-error">
                        <Icon name="alert" size={12} />
                        <span>{endpoint.error ?? endpoint.catalogError ?? '端点不可用'}</span>
                      </p>
                    ) : null}
                    {status === 'empty' && endpoint.catalogError === undefined ? (
                      <p className="model-picker-note">端点可用，但没有报告模型目录。</p>
                    ) : null}
                    {endpoint.models.map((model) => {
                      const position = rowIndex.get(`${endpoint.id}\u0000${model.id}`) ?? -1
                      const selected = selection?.provider === endpoint.id && selection.model === model.id
                      const meta = modelMeta(model)
                      return (
                        <div
                          // 行不是 tab 停靠点：键盘走上下键与回车，指针走点击。
                          role="option"
                          tabIndex={-1}
                          id={position < 0 ? undefined : optionIdOf(position)}
                          key={`${endpoint.id}\u0000${model.id}`}
                          className="model-picker-row"
                          aria-selected={selected}
                          data-selected={selected ? 'true' : undefined}
                          data-cursor={position === cursor ? 'true' : undefined}
                          onClick={() => void choose(endpoint.id, model.id)}
                          onPointerEnter={() => {
                            if (position >= 0) setCursor(position)
                          }}
                        >
                          <span className="model-picker-row-body">
                            <span className="model-picker-row-title">{model.label}</span>
                            <span className="model-picker-row-meta">
                              {isFreeModel(model) ? (
                                <span className="model-picker-free" title="端点声明的输入与输出价格都是 0">免费</span>
                              ) : null}
                              {model.label === model.id ? null : <span className="mono">{model.id}</span>}
                              {meta.length === 0 ? null : <span>{meta.join(' · ')}</span>}
                            </span>
                          </span>
                          {selected ? <Icon name="check" size={14} /> : null}
                        </div>
                      )
                    })}
                  </section>
                )
              })
            )}
          </div>

          {currentModel !== undefined && currentModel.reasoningEfforts.length > 0 ? (
            <div className="model-picker-effort">
              <span className="model-picker-effort-label">推理</span>
              <div className="model-picker-effort-options" role="group" aria-label="推理档位">
                <button
                  type="button"
                  className="model-picker-effort-option"
                  data-active={selection?.reasoningEffort === undefined ? 'true' : undefined}
                  onClick={() => pickEffort(undefined)}
                >
                  默认
                </button>
                {currentModel.reasoningEfforts.map((effort) => (
                  <button
                    type="button"
                    key={effort.id}
                    className="model-picker-effort-option"
                    data-active={selection?.reasoningEffort === effort.id ? 'true' : undefined}
                    onClick={() => pickEffort(effort.id)}
                  >
                    {effort.label ?? EFFORT_NAMES[effort.id] ?? effort.id}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          <footer className="model-picker-foot">
            <div className="model-picker-foot-actions">
              <button
                type="button"
                className="menu-link"
                onClick={() => {
                  close()
                  surfaces.open('settings', { tab: 'models' })
                }}
              >
                <Icon name="settings" size={12} />
                管理端点
              </button>
              {/* 目录是宿主侧的事实，这里只是把它重读一次的入口；失败原因在列表里。 */}
              {broken ? (
                <button type="button" className="menu-link" onClick={() => void refreshModels()}>
                  <Icon name="refresh" size={12} />
                  刷新目录
                </button>
              ) : null}
            </div>
            <span className="model-picker-hint">
              {session === undefined ? '首条消息使用' : '下一轮请求生效'}
            </span>
          </footer>
        </div>,
        document.body,
      ) : null}
    </>
  )
}
