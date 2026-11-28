import type { UiRowOverride } from './rows'

/** 覆盖文件在构建产物里的位置；放在 public/ 下随 dist 一起发布。 */
const OVERRIDES_URL = '/ui.rows.json'

/**
 * 把任意 JSON 读成覆盖声明；坏条目直接丢弃，不因为一个字段拼错就清空全部。
 *
 * @param value - `fetch` 得到的 JSON 值。
 * @returns 可用的覆盖声明；文件形状不认识时为空数组。
 */
export function parseRowOverrides(value: unknown): UiRowOverride[] {
  if (typeof value !== 'object' || value === null) return []
  const rows = (value as { rows?: unknown }).rows
  if (!Array.isArray(rows)) return []
  const overrides: UiRowOverride[] = []
  for (const entry of rows) {
    if (typeof entry !== 'object' || entry === null) continue
    const item = entry as Record<string, unknown>
    if (typeof item.id !== 'string' || item.id === '') continue
    const override: { -readonly [K in keyof UiRowOverride]: UiRowOverride[K] } = { id: item.id }
    if (item.disabled === true) override.disabled = true
    if (typeof item.use === 'string' && item.use !== '') override.use = item.use
    if (typeof item.title === 'string') override.title = item.title
    if (typeof item.order === 'number' && Number.isFinite(item.order)) override.order = item.order
    overrides.push(override)
  }
  return overrides
}

/**
 * 读取部署时放进 `public/ui.rows.json` 的覆盖声明。
 *
 * 404 视为没有覆盖（示例文件 `ui.rows.example.json` 默认不生效）；网络或
 * 解析失败同样回落到空数组，覆盖文件坏了不能拖垮页面。
 *
 * @returns 覆盖声明；没有覆盖时为空数组。
 */
export async function loadRowOverrides(): Promise<UiRowOverride[]> {
  try {
    const response = await fetch(OVERRIDES_URL, { cache: 'no-store' })
    // 静态服务对未知路径会回落到 index.html，因此按 content-type 认 JSON。
    if (!response.ok) return []
    if (!(response.headers.get('content-type') ?? '').includes('json')) return []
    return parseRowOverrides(await response.json())
  } catch {
    return []
  }
}
