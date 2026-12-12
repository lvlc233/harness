/**
 * 贴着输入卡的浮层几何：命令菜单与模型选择器共用一份。
 *
 * 锚点永远是整张输入卡：浮层不压在卡上——会话态往上开、空态往下开，首选方向
 * 放不下时才换边。
 */

/** 浮层的位置：固定定位的坐标与尺寸。 */
export interface PanelBox {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly maxHeight: number
}

/** 算浮层位置用的尺寸与方向。 */
export interface PanelBoxOptions {
  /** 期望宽度；视口更窄时按视口收缩。 */
  readonly width: number
  /** 高度下限：空间再小也至少给这么多，靠内部滚动。 */
  readonly minHeight: number
  /** 高度上限。 */
  readonly maxHeight: number
  /** 首选方向：true 向上开，false 向下开。 */
  readonly preferUp: boolean
  /** 与视口边缘的距离；默认 12。 */
  readonly margin?: number
  /** 与锚点的距离；默认 8。 */
  readonly gap?: number
}

const DEFAULT_MARGIN = 12
const DEFAULT_GAP = 8

/**
 * 按锚点矩形算浮层位置。
 * @param rect - 锚点矩形（整张输入卡）。
 * @param options - 尺寸与首选方向。
 * @returns 固定定位用的坐标与尺寸。
 */
export function panelBoxOf(rect: DOMRect, options: PanelBoxOptions): PanelBox {
  const margin = options.margin ?? DEFAULT_MARGIN
  const gap = options.gap ?? DEFAULT_GAP
  const width = Math.min(options.width, window.innerWidth - margin * 2)
  const left = Math.min(Math.max(margin, rect.left), window.innerWidth - width - margin)
  const above = rect.top - margin - gap
  const below = window.innerHeight - rect.bottom - margin - gap
  const roomPreferred = options.preferUp ? above : below
  const roomFallback = options.preferUp ? below : above
  const usePreferred = roomPreferred >= options.minHeight || roomPreferred >= roomFallback
  const openUp = usePreferred ? options.preferUp : !options.preferUp
  const room = usePreferred ? roomPreferred : roomFallback
  const maxHeight = Math.min(options.maxHeight, Math.max(options.minHeight, room))
  const top = openUp ? rect.top - gap - maxHeight : rect.bottom + gap
  return { left, top: Math.max(margin, top), width, maxHeight }
}
