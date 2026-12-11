/**
 * 模型选择器看到的世界：端点与模型。
 *
 * `/api/models` 给的是一份扁平目录：`providers[]` 各带自己的模型。这个文件把它
 * 折成界面需要的两层，并且只折一次事实、不做第二份状态：
 *
 * - **端点**（provider）是一个 baseURL + 一把凭证 + 一种协议。它不是模型厂商：
 *   一个网关端点可以同时提供 gpt、claude、qwen，界面必须按端点分组，不能按模型
 *   名字里的厂商猜。
 * - **模型**属于端点。同一个模型 id 出现在两个端点上是两个可选目标（不同 key、
 *   不同价格），不能按 id 去重。
 *
 * 这里没有网络、没有缓存、没有默认值补全：端点没配置、目录没读到，就把原因原样
 * 带出来；模型没声明上下文窗口或推理档位时，字段就是缺的。
 *
 * @module @new-harness/client-ui-core/model-picker
 */

import type { ModelCatalog } from './harness-runtime'

/** 选择器里的一个模型：端点声明的能力，不补默认值。 */
export interface PickerModel {
  /** 端点认识的模型名。 */
  readonly id: string
  /** 给人看的名字；端点没声明时就是 id。 */
  readonly label: string
  /** 上下文窗口；端点没声明时省略。 */
  readonly contextWindow?: number
  /** 单次输出上限；端点没声明时省略。 */
  readonly maxOutputTokens?: number
  /** 可用推理档位；端点没声明时为空数组（不是“没有推理能力”，是没说）。 */
  readonly reasoningEfforts: readonly { readonly id: string; readonly label?: string }[]
  /** 接受的输入模态；端点没声明时省略。 */
  readonly inputModalities?: readonly ('text' | 'image')[]
  /** 端点声明的输入价格（每百万 token）；没声明时省略，0 表示端点声明这项免费。 */
  readonly priceIn?: number
  /** 端点声明的输出价格（每百万 token）；没声明时省略。 */
  readonly priceOut?: number
}

/** 选择器里的一个端点：状态必须原样可见，失败的端点不能被藏起来。 */
export interface PickerEndpoint {
  /** 端点身份。 */
  readonly id: string
  /** 给人看的名字；端点没声明时就是 id。 */
  readonly label: string
  /** 这个端点当前是否可用。 */
  readonly configured: boolean
  /** 配置失败的原因；可用时省略。 */
  readonly error?: string
  /** 最近一次目录发现失败的原因；没失败过时省略。 */
  readonly catalogError?: string
  /** 这个端点自己提供的模型，按端点声明的顺序；不去重、不跨端点合并。 */
  readonly models: readonly PickerModel[]
}

/** 一次选择：端点 + 模型 + 可选的推理档位。 */
export interface PickerSelection {
  /** 端点身份。 */
  readonly provider: string
  /** 模型名。 */
  readonly model: string
  /** 显式选择的推理档位；没选过时省略。 */
  readonly reasoningEffort?: string
}

/**
 * 把 `/api/models` 折成端点列表。
 *
 * 顺序就是宿主报告的顺序（挂载顺序），不排序：端点顺序是部署事实，不是偏好。
 * @param catalog - `/api/models` 的载荷。
 * @returns 端点列表；`providers` 缺席时为空数组。
 */
export function modelEndpointsOf(catalog: Pick<ModelCatalog, 'providers'>): readonly PickerEndpoint[] {
  return (catalog.providers ?? []).map((provider) => ({
    id: provider.id,
    label: provider.label ?? provider.id,
    configured: provider.configured,
    ...(provider.error === undefined ? {} : { error: provider.error }),
    ...(provider.catalogError === undefined ? {} : { catalogError: provider.catalogError }),
    models: provider.models.map((model) => ({
      id: model.id,
      // 端点的模型 label 常常自带厂商名（DeepSeek Chat、Kimi K3）；再叠一次端点名
      // 只会得到“Anthropic Kimi K3”这种假归属，所以 label 就按端点说的显示。
      label: model.label ?? model.id,
      ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
      ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
      reasoningEfforts: model.reasoningEfforts ?? [],
      ...(model.inputModalities === undefined ? {} : { inputModalities: model.inputModalities }),
      ...(model.priceIn === undefined ? {} : { priceIn: model.priceIn }),
      ...(model.priceOut === undefined ? {} : { priceOut: model.priceOut }),
    })),
  }))
}

/**
 * 在这些端点里按端点 + 模型找一条。
 *
 * 只按 id 找是不够的：同一个模型 id 在多个端点上就是多个目标，端点必须一起比。
 * @param endpoints - 端点列表。
 * @param provider - 端点身份。
 * @param model - 模型名。
 * @returns 命中的模型；端点不存在或模型不在该端点上时为 undefined。
 */
export function pickerModelOf(
  endpoints: readonly PickerEndpoint[],
  provider: string,
  model: string,
): PickerModel | undefined {
  return endpoints.find((endpoint) => endpoint.id === provider)?.models.find((entry) => entry.id === model)
}

/**
 * 一个端点的状态：有没有可用性，还是连目录都读不到。
 *
 * 界面用这三档决定圆点颜色与是否把失败原因摆出来；它不是新的业务状态，
 * 只是把 `configured` / `catalogError` / `models` 三个事实读成一句话。
 * @param endpoint - 端点。
 * @returns `ready` 有模型；`empty` 可用但没有目录；`failed` 配置或目录失败。
 */
export function endpointStatusOf(endpoint: PickerEndpoint): 'ready' | 'empty' | 'failed' {
  if (!endpoint.configured || (endpoint.catalogError !== undefined && endpoint.models.length === 0)) return 'failed'
  return endpoint.models.length > 0 ? 'ready' : 'empty'
}

/**
 * 当前会话在用的选择。
 *
 * 宿主报告的 `selection` 是会话事实；读不到时退回部署默认（`default`），
 * 两者都没有才返回 undefined。调用方据此显示“还不知道用哪个模型”，
 * 不拿模型列表第一项冒充。
 * @param catalog - `/api/models` 的载荷。
 * @param session - 会话侧记下的选择；草稿会话用草稿值。
 * @returns 当前选择，或 undefined。
 */
export function currentSelectionOf(
  catalog: Pick<ModelCatalog, 'default' | 'primaryRoutes' | 'selection'>,
  session: { readonly provider?: string; readonly model?: string } | undefined,
): PickerSelection | undefined {
  if (catalog.selection !== undefined) {
    return {
      provider: catalog.selection.provider,
      model: catalog.selection.model,
      ...(catalog.selection.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: catalog.selection.reasoningEffort }),
    }
  }
  if (session?.provider !== undefined && session.model !== undefined) {
    return { provider: session.provider, model: session.model }
  }
  if (catalog.default.model !== '') {
    return { provider: catalog.default.provider, model: catalog.default.model }
  }
  return undefined
}

/**
 * 空态（还没有会话）时首条消息该用的选择。
 *
 * 两种来源，按顺序取一个在目录里能点到的：宿主报告的当前选择（也就是上一次用的
 * 模型，切换过的会话重开时仍然成立），否则部署默认。目录里点不到的 id 不给用，
 * 否则首条消息会带着一个选不到的模型去建会话。
 * @param catalog - `/api/models` 的载荷；还没读到时为 undefined。
 * @returns 端点与模型；两者都没有时都为空串，表示交给宿主决定。
 */
export function draftSelectionOf(
  catalog: Pick<ModelCatalog, 'providers' | 'selection' | 'default'> | undefined,
): { provider: string; model: string } {
  if (catalog === undefined) return { provider: '', model: '' }
  const endpoints = modelEndpointsOf(catalog)
  const reported = catalog.selection
  if (reported !== undefined && pickerModelOf(endpoints, reported.provider, reported.model) !== undefined) {
    return { provider: reported.provider, model: reported.model }
  }
  const fallback = catalog.default
  if (fallback.model === '') return { provider: '', model: '' }
  // 部署默认可能是目录里没报告的模型：那样也只能照写，它本来就是宿主的默认。
  return { provider: fallback.provider, model: fallback.model }
}

/**
 * 按搜索词过滤模型。
 *
 * 匹配端点名、模型 id 与模型 label，大小写不敏感；空词返回原列表。这是给人找
 * 东西用的，不是解析意图，所以只做包含匹配，不猜同义词。
 * @param endpoints - 端点列表。
 * @param query - 搜索词（已 trim）。
 * @returns 过滤后的端点；没有命中的端点整条去掉。
 */
export function filterEndpoints(
  endpoints: readonly PickerEndpoint[],
  query: string,
): readonly PickerEndpoint[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') return endpoints
  const hits = (text: string): boolean => text.toLowerCase().includes(needle)
  return endpoints
    .map((endpoint) => ({
      ...endpoint,
      models: hits(endpoint.label) || hits(endpoint.id)
        ? endpoint.models
        : endpoint.models.filter((model) => hits(model.id) || hits(model.label)),
    }))
    .filter((endpoint) => endpoint.models.length > 0)
}
